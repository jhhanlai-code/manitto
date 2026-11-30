package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExistingV1StorageAndBackup(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "activities.json")
	old := []byte("{\"activities\":[],\"active\":null,\"admin\":{\"s\":\"demo\",\"h\":\"demo\"}}")
	if err := os.WriteFile(path, old, 0600); err != nil {
		t.Fatal(err)
	}
	actual, err := dataDir(t.TempDir(), dir)
	if err != nil || actual != dir {
		t.Fatalf("explicit v1 path failed: %s, %v", actual, err)
	}

	app := &localApp{dir: dir, origin: "http://127.0.0.1:9001"}
	// The enclosing loopback router strips the token and slash before passing the endpoint.
	req := httptest.NewRequest(http.MethodGet, app.origin+"/data", nil)
	req.URL.Path = "data"
	res := httptest.NewRecorder()
	app.ServeHTTP(res, req)
	if res.Code != 200 || res.Body.String() != string(old) {
		t.Fatalf("failed to read v1 data, status %d", res.Code)
	}

	newData := "{\"activities\":[],\"active\":null,\"admin\":null}"
	req = httptest.NewRequest(http.MethodPost, app.origin+"/data", strings.NewReader(newData))
	req.URL.Path = "data"
	res = httptest.NewRecorder()
	app.ServeHTTP(res, req)
	if res.Code != 403 {
		t.Fatalf("foreign request was not rejected, status %d", res.Code)
	}

	req = httptest.NewRequest(http.MethodPost, app.origin+"/data", strings.NewReader(newData))
	req.URL.Path = "data"
	req.Header.Set("Origin", app.origin)
	res = httptest.NewRecorder()
	app.ServeHTTP(res, req)
	if res.Code != 200 {
		t.Fatalf("save status %d", res.Code)
	}
	written, err := os.ReadFile(path)
	if err != nil || string(written) != newData {
		t.Fatalf("unable to replace saved record, %v", err)
	}
	backups, err := os.ReadDir(filepath.Join(dir, "backup"))
	if err != nil || len(backups) != 1 {
		t.Fatalf("missing backup, %v", err)
	}
	previous, err := os.ReadFile(filepath.Join(dir, "backup", backups[0].Name()))
	if err != nil || string(previous) != string(old) {
		t.Fatalf("backup did not preserve v1 bytes, %v", err)
	}
}
