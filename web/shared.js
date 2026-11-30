import { createClient } from '@supabase/supabase-js';
import { config } from './config.js';

export const app = document.querySelector('#app');
export const logoutButton = document.querySelector('#logout');
const notice = document.querySelector('#notice');
export const html = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const label = s => s ? s.no + '번 ' + s.name : '—';
export const formatTime = timestamp => timestamp ? new Intl.DateTimeFormat('ko-KR', {
  dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Seoul',
}).format(new Date(timestamp)) : 'v1 이관';
export const datesLabel = a => (a.starts_on || '시작일 미정') + ' ~ ' + (a.ends_on || '종료일 미정');

export function say(message = '', error = false) {
  notice.textContent = message;
  notice.dataset.error = String(error);
}

export function clientFor(mode) {
  return createClient(config.url, config.key, {
    auth: { storage: sessionStorage, storageKey: 'manitto-' + mode, detectSessionInUrl: false },
    global: { fetch: (url, options) => fetch(url, { ...options, cache: 'no-store' }) },
  });
}

export async function rpc(client, name, params) {
  const { data, error } = await client.rpc('manitto_' + name, params);
  if (error) throw error;
  return data;
}

export const field = (name, title, value = '', type = 'text', attrs = '') =>
  '<label>' + title + '<input name="' + name + '" type="' + type + '" value="' + html(value) + '" ' + attrs + '></label>';
export function dateFields(activity = {}) {
  return '<div class="field-grid">' + field('start', '시작일', activity.starts_on, 'date') +
    field('end', '종료일', activity.ends_on, 'date') + field('publicDate', '공개일', activity.reveal_on, 'date') + '</div>';
}

export function busyForm(form, handler) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.dataset.busy === 'true') return;
    form.dataset.busy = 'true';
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    say();
    try { await handler(new FormData(form)); }
    catch (error) { say(error.message || '요청을 완료할 수 없습니다.', true); }
    finally { form.dataset.busy = 'false'; submit.disabled = form.dataset.captchaPending === 'true'; }
  });
}

let captchaScript;
export async function captcha(form) {
  if (!config.captcha) return undefined;
  const mount = form.querySelector('[data-captcha]');
  const submit = form.querySelector('[type=submit]');
  const pending = value => {
    form.dataset.captchaPending = String(value);
    submit.disabled = value || form.dataset.busy === 'true';
  };
  pending(true);
  if (!captchaScript) {
    captchaScript = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
  }
  try {
    await captchaScript;
    const widget = window.turnstile.render(mount, {
      sitekey: config.captcha,
      'response-field': false,
      callback: () => pending(false),
      'expired-callback': () => pending(true),
      'error-callback': () => { pending(true); say('로그인 보안 확인을 다시 시도해 주세요.', true); },
    });
    return {
      token: () => window.turnstile.getResponse(widget),
      reset: () => { pending(true); window.turnstile.reset(widget); },
      remove: () => { window.turnstile.remove(widget); pending(false); },
    };
  } catch {
    say('로그인 보안 확인을 불러오지 못했습니다. 페이지를 다시 열어 주세요.', true);
    return undefined;
  }
}

export function watch(client, id, audience, callback) {
  const channel = client.channel('manitto-' + audience + '-' + id)
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'manitto_sync',
      filter: 'activity_id=eq.' + id }, event => {
      if (event.new.audience === audience) callback();
    })
    .subscribe(status => { if (status === 'SUBSCRIBED') callback(); });
  const timer = setInterval(() => { if (!document.hidden) callback(); }, 30000);
  const resume = () => { if (!document.hidden) callback(); };
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('online', resume);
    void client.removeChannel(channel);
  };
}
