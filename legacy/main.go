package main

import (
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/skip2/go-qrcode"
)

//go:embed index.html
var assets embed.FS

var activityID = regexp.MustCompile(`^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$`)

func validActivityURL(raw string) bool {
	if len(raw) > 512 {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" ||
		parsed.User != nil || parsed.Fragment != "" {
		return false
	}
	query, err := url.ParseQuery(parsed.RawQuery)
	return err == nil && len(query) == 1 && len(query["activity"]) == 1 && activityID.MatchString(query.Get("activity"))
}

type localApp struct {
	dir       string
	origin    string
	onlineURL string
	mu        sync.Mutex
	shutdown  func()
}

func main() {
	dirFlag := flag.String("data-dir", "", "use existing activities.json in this directory")
	headless := flag.Bool("headless", false, "print the local address instead of opening the default browser")
	flag.Parse()

	exe, err := os.Executable()
	if err != nil {
		fatal(err)
	}
	dir, err := dataDir(filepath.Dir(exe), *dirFlag)
	if err != nil {
		fatal(err)
	}
	onlineURL, err := readOnlineURL(filepath.Join(filepath.Dir(exe), "online-url.txt"))
	if err != nil {
		fatal(err)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		fatal(err)
	}
	var token [24]byte
	if _, err := rand.Read(token[:]); err != nil {
		fatal(err)
	}
	prefix := "/" + hex.EncodeToString(token[:]) + "/"
	origin := "http://" + listener.Addr().String()
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 15 * time.Second}
	app := &localApp{dir: dir, origin: origin, onlineURL: onlineURL, shutdown: func() { _ = server.Close() }}
	mux := http.NewServeMux()
	mux.Handle(prefix, http.StripPrefix(prefix, app))
	server.Handler = mux
	if *headless {
		fmt.Println(origin + prefix)
	} else if err := exec.Command("rundll32", "url.dll,FileProtocolHandler", origin+prefix).Start(); err != nil {
		fatal(err)
	}
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, err)
	os.Exit(1)
}

func dataDir(exeDir, override string) (string, error) {
	if override != "" {
		path, err := filepath.Abs(override)
		if err != nil {
			return "", err
		}
		info, err := os.Stat(filepath.Join(path, "activities.json"))
		if err != nil || !info.Mode().IsRegular() {
			return "", fmt.Errorf("--data-dir must contain an existing activities.json")
		}
		return path, nil
	}
	local := filepath.Join(exeDir, "data")
	if _, err := os.Stat(filepath.Join(local, "activities.json")); err == nil {
		return local, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	appData := os.Getenv("LOCALAPPDATA")
	if appData != "" {
		fallback := filepath.Join(appData, "Manitto")
		if _, err := os.Stat(filepath.Join(fallback, "activities.json")); err == nil {
			return fallback, nil
		}
		if err := os.MkdirAll(local, 0700); err != nil {
			return fallback, os.MkdirAll(fallback, 0700)
		}
	}
	return local, os.MkdirAll(local, 0700)
}

func readOnlineURL(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	text := strings.TrimSpace(strings.TrimPrefix(string(raw), "\ufeff"))
	if text == "" {
		return "", nil
	}
	parsed, err := url.Parse(text)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", fmt.Errorf("online-url.txt must contain the HTTPS teacher page URL")
	}
	return parsed.String(), nil
}

func (a *localApp) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Frame-Options", "DENY")
	if "http://"+r.Host != a.origin || (r.Method == http.MethodPost && r.Header.Get("Origin") != a.origin) {
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}
	switch r.URL.Path {
	case "":
		if r.Method != http.MethodGet {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		page, _ := assets.ReadFile("index.html")
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(page)
	case "settings":
		if r.Method != http.MethodGet {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"onlineURL": a.onlineURL})
	case "qr":
		if r.Method != http.MethodGet {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		target := r.URL.Query().Get("url")
		if !validActivityURL(target) {
			http.Error(w, "Invalid activity URL", http.StatusBadRequest)
			return
		}
		png, err := qrcode.Encode(target, qrcode.Medium, 288)
		if err != nil {
			http.Error(w, "Could not create QR", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(png)
	case "data":
		a.mu.Lock()
		defer a.mu.Unlock()
		a.serveData(w, r)
	case "exit":
		if r.Method != http.MethodPost {
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}
		_, _ = w.Write([]byte("ok"))
		time.AfterFunc(250*time.Millisecond, a.shutdown)
	default:
		http.NotFound(w, r)
	}
}

func (a *localApp) serveData(w http.ResponseWriter, r *http.Request) {
	file := filepath.Join(a.dir, "activities.json")
	switch r.Method {
	case http.MethodGet:
		data, err := os.ReadFile(file)
		if errors.Is(err, os.ErrNotExist) {
			data = []byte("null")
		} else if err != nil {
			http.Error(w, "Could not read data", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(data)
	case http.MethodPost:
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<20))
		var candidate struct {
			Activities json.RawMessage
		}
		if err != nil || json.Unmarshal(data, &candidate) != nil ||
			len(candidate.Activities) == 0 || candidate.Activities[0] != '[' {
			http.Error(w, "Invalid data", http.StatusBadRequest)
			return
		}
		if err := a.save(file, data); err != nil {
			http.Error(w, "Could not save data", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte("ok"))
	default:
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
	}
}

func (a *localApp) save(file string, data []byte) error {
	if old, err := os.ReadFile(file); err == nil {
		backup := filepath.Join(a.dir, "backup")
		if err := os.MkdirAll(backup, 0700); err != nil {
			return err
		}
		name := time.Now().Format("20060102-150405.000000000") + ".json"
		if err := os.WriteFile(filepath.Join(backup, name), old, 0600); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	tmp, err := os.CreateTemp(a.dir, "activities-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, writeErr := tmp.Write(data)
	syncErr := tmp.Sync()
	closeErr := tmp.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), file)
}
