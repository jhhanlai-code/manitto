import { config } from './config.js';
import { app, clientFor, say } from './shared.js';
import { uuidPattern } from './model.js';
import { studentApp } from './student.js';
import { teacherApp } from './teacher.js';

const activity = new URLSearchParams(location.search).get('activity');
if (config.setupPreview) {
  app.innerHTML = '<section class="panel narrow"><h1>웹 접속 준비 중입니다</h1><p>교사와 학생은 로그인 설정이 끝나면 이 주소를 이용할 수 있습니다.</p></section>';
} else if (activity !== null && !uuidPattern.test(activity)) {
  app.innerHTML = '<section class="panel narrow"><h1>활동 주소를 확인해 주세요</h1><p>선생님에게 새 활동 링크나 QR을 받아 주세요.</p></section>';
} else if (!config.url || !config.key) {
  app.innerHTML = '<section class="panel narrow"><h1>서버 연결 설정이 필요합니다</h1><p>교사용 배포 안내에 따라 Supabase URL과 공개 키를 설정해 주세요.</p></section>';
} else {
  const start = activity ? studentApp(clientFor('student'), activity) : teacherApp(clientFor('teacher'));
  start.catch(error => say(error.message || '페이지를 열 수 없습니다.', true));
}
