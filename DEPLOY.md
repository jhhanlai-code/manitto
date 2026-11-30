# GitHub Pages 및 Supabase 배포

## 계정과 권한

| 서비스 | 필요한 권한과 설정 |
|---|---|
| GitHub | 대상 저장소에 소스를 반영할 쓰기 권한, Pages의 게시 소스와 Actions 변수를 관리할 권한, GitHub Pages와 Actions가 허용되는 저장소 설정 |
| Supabase | 대상 프로젝트의 Owner 또는 Administrator 등 Auth 설정 변경 권한, SQL 마이그레이션 적용 및 교사 Auth 사용자 등록 권한 |
| Cloudflare | Pages 호스트를 허용하는 Turnstile 위젯을 만들고 관리할 권한 |
| 학급 운영 | 교사용 Supabase 프로젝트에 학생 정보를 저장할 수 있는지 확인하고 사용할 명단과 보관 기간을 결정 |

운영 저장소, Supabase 프로젝트와 Turnstile 위젯은 사용자 계정에서 선택합니다. 인증 토큰과 비밀 키는 각 서비스 설정 화면이나 기존 인증 세션에서만 사용합니다. [GitHub Pages 설정](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site) · [Supabase 역할](https://supabase.com/docs/guides/platform/access-control)

## 1. Supabase 준비

1. 전용 Supabase 프로젝트를 엽니다. URL은 예를 들어 https://PROJECT_REF.supabase.co입니다. Data API를 켜고 기본 public 스키마를 노출합니다. manitto_private 스키마는 비노출 상태로 둡니다.
2. 새 프로젝트는 SQL Editor에서 [기본 마이그레이션](supabase/migrations/20261130000000_manitto.sql), [v2.1 카드 인쇄](supabase/migrations/20261130000100_card_printing.sql), [v2.2 명단 및 미션 기간](supabase/migrations/20261130000200_roster_mission_period.sql)을 순서대로 한 번씩 적용합니다. 기존 프로젝트는 아직 적용하지 않은 파일부터 실행하세요. Supabase CLI를 쓰는 저장소라면 같은 파일을 마이그레이션 이력으로 적용합니다. Supabase Realtime에서 supabase_realtime publication의 public.manitto_sync 테이블과 UPDATE 이벤트를 확인합니다.
3. Authentication 설정에서 **Allow new users to sign up**, **Allow anonymous sign-ins**, 이메일·비밀번호 로그인을 켭니다. 전체 가입 허용을 끄면 익명 학생 계정 생성도 차단됩니다. 교사 기능은 아래에서 등록한 계정만 사용할 수 있습니다. 일반 이메일 가입을 허용하는 경우 메일 확인을 유지하세요.
4. Authentication → Users에서 운영 교사의 이메일·비밀번호 사용자를 만듭니다. 만들기 또는 초대 절차에서 이메일 확인을 완료한 뒤, 해당 교사의 UUID를 확인해 SQL Editor에서 등록합니다.

    insert into manitto_private.teachers (user_id)
    values ('REPLACE_WITH_TEACHER_AUTH_UUID'::uuid)
    on conflict do nothing;

5. Cloudflare Turnstile에서 **Managed** 위젯을 만듭니다. 운영 GitHub Pages 호스트(예. OWNER.github.io) 또는 지정한 커스텀 호스트를 허용합니다. Supabase Authentication의 Bot and Abuse Protection에서 Turnstile을 선택하고 **위젯 Secret Key**를 입력합니다. 공개 Site Key는 아래 GitHub 변수에 설정합니다.
6. GitHub에 사용할 Supabase 공개 키는 **Publishable key** 또는 기존 anon 키입니다. service_role, sb_secret, 데이터베이스 비밀번호, Turnstile Secret Key는 Supabase/Cloudflare 설정에만 보관합니다.

[Supabase 익명 로그인](https://supabase.com/docs/guides/auth/auth-anonymous) · [Supabase CAPTCHA](https://supabase.com/docs/guides/auth/auth-captcha) · [Realtime 설정](https://supabase.com/docs/guides/realtime/postgres-changes)

## 2. GitHub Pages 게시

1. 프로그램 소스 ZIP의 루트 내용만 별도 저장소에 올립니다. 운동장 번호 뽑기 프로젝트 폴더 전체, Windows의 data와 backup 폴더, JSON 백업, 학생 인쇄 PDF, 실제 PIN 및 비밀친구 결과가 포함된 파일은 저장소와 Actions 아티팩트 업로드 대상에서 제외합니다. 저장소에 이미 올라간 파일은 .gitignore로 제거되지 않으므로 커밋 전 변경 내역을 확인합니다.
2. GitHub에서 **Settings → Pages → Build and deployment → Source → GitHub Actions**를 선택합니다.
3. **Settings → Secrets and variables → Actions → Variables**에 아래의 공개 값 세 개를 등록합니다.

   | 변수 | 값 |
   |---|---|
   | MANITTO_SUPABASE_URL | Supabase HTTPS 프로젝트 URL |
   | MANITTO_SUPABASE_KEY | Supabase 공개 Publishable key 또는 anon 키 |
   | MANITTO_TURNSTILE_SITE_KEY | Cloudflare Turnstile 공개 Site Key |

4. 기본 브랜치에서 **Actions → 마니또 GitHub Pages → Run workflow**를 실행합니다. 운영 배포는 세 가지 공개 설정값을 검증합니다. 인증 설정 전에 URL만 확인하려면 준비 화면 옵션을 선택할 수 있습니다. 준비 화면에서는 교사·학생 로그인 요청을 보내지 않습니다. PR에서는 테스트만 실행되고, 배포는 기본 브랜치에서 수동 시작합니다. Pages 작업은 contents: read, pages: write, id-token: write를 사용하며 dist만 게시합니다.
5. 성공한 작업의 페이지 주소를 교사 페이지로 사용합니다. 학생 페이지 주소는 각 활동에서 자동으로 만들어집니다. URL에는 활동 ID가 있고 PIN과 이름은 포함되지 않습니다.

[GitHub Pages 사용자 지정 워크플로](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)

## 3. 운영 확인

1. 실제 학급을 이관하기 전에 가상 학생 두세 명으로 검증합니다. 추첨 후 PIN 없이 카드를 미리 보고, **명단·PIN → 일괄 설정**으로 발급한 다음 카드에 QR과 10자리 PIN이 표시되는지 확인합니다. 모바일로 QR을 열어 비밀친구 확인, 미션 실시간 반영, 추리, 교사 수행 기록을 확인합니다.
2. 다른 학생의 PIN이나 다른 활동 링크를 넣어 기존 학생의 정보에 접근할 수 없는지 확인합니다. 교사가 PIN을 재발급한 뒤 학생의 이전 세션이 만료되는지 확인합니다.
3. 학교망과 스마트폰 데이터망에서 Turnstile 및 WebSocket 연결을 확인합니다. Realtime을 사용할 수 없을 때 화면을 보는 중에는 30초 간격으로 새로 확인하고, 탭이 다시 표시되거나 연결이 복구될 때도 확인합니다.
4. 테스트 활동을 삭제하고 실제 이관을 진행합니다. 전용 Supabase 프로젝트에 쌓이는 만료 학생 세션과 불필요한 익명 Auth 사용자는 운영 주기에 맞춰 정리합니다. 익명 Auth 사용자 삭제 전에 사용 중인 계정인지 확인합니다.

## 접근 범위와 저장 위치

- 온라인 PIN은 무작위 10자리 문자열로 발급되며, Supabase에는 인증용 bcrypt 해시와 재인쇄용 AES-256 암호문을 저장합니다. 암호문과 키는 비공개 스키마에 있고 활동 소유 교사만 인쇄용 RPC를 호출할 수 있습니다. 기존 v2.0에서 발급한 PIN은 인증에는 쓸 수 있으며 재인쇄용 암호문을 보관하던 방식이 아니므로 카드에 표시하려면 재발급이 필요합니다. PIN을 재발급하면 이전 PIN과 기존 세션이 함께 만료됩니다.
- 교사 계정 허용 목록과 학생 PIN 세션을 각 RPC가 확인합니다. 학생에게는 본인의 기록과 직접 요청한 비밀친구만 반환합니다. 추리 선택지는 인증된 활동의 참여 학생 이름과 번호입니다. 교사는 본인 소유 활동만 읽고 수정합니다.
- Realtime에 연결되는 공개 스키마 테이블은 활동별 변경 번호와 대상 구분을 보관하고 RLS로 대상별 조회를 제한합니다. 학생 이름, PIN, 배정 결과, 미션·추리 본문은 비공개 테이블에 있습니다.
- Windows 오프라인 저장 파일과 인쇄물에는 실제 학생 정보가 포함될 수 있습니다. Windows판은 교사 PC에서 사용합니다. 학생 스마트폰·태블릿에는 웹 앱을 안내합니다. 두 환경의 로그인과 PIN은 각각 독립적으로 관리됩니다.
