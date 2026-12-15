# Changelog

이 프로젝트의 주요 변경 사항을 기록한다.
형식은 [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)를,
버전 규칙은 [Semantic Versioning](https://semver.org/spec/v2.0.0.html)을 따른다.

**0.x 표기 동안에는 공개 표면 — 설정 스키마, 원격 명령 집합, `Transport` 계약 —
이 메이저 버전 없이 바뀔 수 있다.** README의 "지원 범위"를 참조.

## [Unreleased]

## [0.9.0] - 2026-12-15

### Security

- RoboClaw gRPC 서버는 기본으로 `127.0.0.1`에만 바인딩한다. 비루프백 호스트는 `robo_claw.allowInsecure` 설정과 무관하게 피어 토큰 없이는 시작을 거부한다. 평문 gRPC 노출 범위를 README에 문서화했다
- Telegram Bot API 요청 실패 오류에서 봇 토큰을 리댁션한다(`bot<id>:<secret>`). API 오류 `description`과 설정된 토큰 원문도 모든 오류 경로에서 제거하고, 토큰이 포함된 원본 오류를 `cause`로 첨부하지 않는다. 다운로드 URL을 오류에 넣지 않는다
- Discord 첨부는 HTTPS + `cdn.discordapp.com`·`media.discordapp.net`만 허용한다. 정규화와 `fetchAttachment` 양쪽에서 거부해 임의 호스트 SSRF를 막는다
- 페어링 코드를 CSPRNG(`crypto.randomInt`)로 생성한다
- 무인증 페어링 시도를 전용 레이트 버킷으로 제한하고, 같은 신선한 코드는 대화별로 한 번만 터미널에 표시한다
- 원격 툴 정책을 `input.source === "extension"` 전역 플래그 대신 브리지가 전달한 프롬프트와 일치하는 사용자 메시지의 턴 id에만 적용한다. 다른 확장 입력·로컬 턴 중 대기열 브리지 followUp이 정책을 오염시키지 않는다
- 브리지가 pi에 주입한 원격 프롬프트 추적 대기열이 가득 차면 오래된 항목을 밀어내지 않고 새 프롬프트를 주입 전에 거부한다. 추적에서 빠진 원격 프롬프트가 로컬 입력으로 오인되어 툴 정책을 우회하지 않는다

### Fixed

- RoboClaw 수신 메시지를 스트림별 promise 체인으로 직렬 처리해 같은 스트림의 메시지가 동시에 실행되지 않는다
- Discord 게이트웨이 `reconnect()`가 소켓을 닫을 때 동기 `close` 이벤트가 재진입해 재접속 타이머가 중복 생성되던 문제를 수정했다
- 일시정지·대기열·스냅샷 대상 키를 `transport:conversationId[#threadId]`로 통일해 Telegram 토픽별 일시정지가 동작한다
- `PI_BOT_CONNECT_STATE`를 한 번 `resolve()`해 파일명만 지정해도 상태 파일과 락 디렉터리가 같은 디렉터리를 사용한다
- Discord REST `User-Agent`를 `package.json`의 버전과 저장소 URL로 구성한다

### Added

- `outbound-queue.test.ts`: 턴 병합, 취소, 최대 대기 거부, 레인 수명주기, 레인 독립성 테스트
- `robo_claw/server.test.ts`, `core/text.test.ts`, `core/notices.test.ts`: gRPC 스트림 래핑과 순수 헬퍼 직접 테스트

### Changed

- 문서의 하드코딩된 테스트 개수를 제거하고, TODO 데이터 소스 완료 상태(`core/todo.ts`)와 RoboClaw 설정 기본값을 갱신했다

### Planned

- Slack 전송 (Socket Mode, mrkdwn, 4000자). conformance harness 1개 + 팩토리 등록이면 된다
- 단일 봇 + 다중 세션 브로커 (G3) — 세션↔대화 바인딩 정책 결정 필요
- 원격 턴을 로컬 TUI에 남기는 맥락 병합 (G2)

## [0.8.0] - 2026-11-23

### Changed

- 대화·토픽별 발행을 독립적으로 처리하고 대기 진행 업데이트는 최신 건으로 합친다.
- 진단 모드에서 메시지 원문과 오류 원문을 제외한 구조화 로그를 표준 오류에 기록한다.

### Fixed

- 페어링 해제 시 진행 카드·최종 답변·다이제스트 발행 대상과 대기 작업을 제거하고 Discord·Telegram 재시도를 취소한다.
- 여러 pi 프로세스의 상태 파일 갱신을 직렬화해 동시 기록 시 다른 세션의 상태를 보존한다.
- Telegram 폴링에 HTTP 제한 시간과 종료 취소를 함께 적용하고, 토픽별로 진행 카드를 따로 편집한다.
- RoboClaw 발행을 방별로 전달하고, 연결 해제 시 해당 방의 오프라인 메시지도 제거한다.

## [0.7.3] - 2026-11-13

### Changed

- `@earendil-works/pi-coding-agent` peer 의존성 범위를 `>=0.85.0`에서 `*`로 변경해 다른 pi 확장과 통일함

## [0.7.2] - 2026-11-13

### Fixed

- 같은 호스트에서 살아있는 PID의 락은 `staleMs`(15분) 경과로 강제 회수하지 않도록 수정해, 다중 `pi` 세션 환경에서 장시간 코딩 시 봇 연결이 가로채이지 않게 함
- `standby` 상태에서 재시도할 때 캐시된 `botId`를 재사용해 불필요한 REST 신원 확인 호출을 생략함
- `agent_start`, `tool_execution_start`, `tool_execution_end`의 진행 카드 발행을 비블로킹 직렬 큐로 분리해 메신저 네트워크 지연이 에이전트 코딩 루프를 멈추지 않도록 개선

## [0.7.1] - 2026-10-23

### Changed

- 기본 실행의 콘솔 로그를 끄고, 다중 pi 세션의 정상적인 대기·자동 인수를 알림 대신 푸터에 표시한다. 상세 로그는 `PI_BOT_CONNECT_DEBUG=1`에서 확인한다
- 시작 시 설정 진단은 한 줄로 요약하고 상세 내용은 `/connect doctor`에 표시한다

### Fixed

- 대기 중인 세션이 저장된 대화로 진행 카드·답변을 자동 전송하며 허위 송신 장애를 알리던 문제
- 지속적인 연결·송신 장애의 알림 폭주를 방지하고 `/connect doctor`에 상태를 반영한다. 비동기 상태 파일 저장 실패도 조용히 누락하지 않는다

## [0.7.0] - 2026-10-22

### Added

- **여러 pi 프로세스 동시 실행 지원 (standby + 자동 인수)** — 다른 프로세스가 보유한 봇 자격증명은 실패가 아니라 `standby`로 분류된다. 알림은 한 줄 경고(`discord: standby — pid 86946 on gram15 owns this bot`), 푸터는 `bot-connect: standby (discord)`, `/connect doctor`는 `standby`와 재시도 주기를 표시한다. 먼저 띄운 프로세스가 종료되면 최대 15초 안에 자동으로 인수한다
- `LockHeldError` — 락 보유를 타입으로 표현한다. 어댑터는 165자 오류 문단 대신 holder(pid/host)를 넘긴다
- `core/status.ts` — 푸터 라벨·`/connect status`·`/connect doctor` 렌더링을 코어로 옮겼다 (`src/index.ts`는 데이터만 모은다)
- `core/start-failure.ts` — 시작 실패를 standby/오류로 분류하고, 알림을 리댁션 + 공백 정규화 + 160자 상한으로 만든다

### Changed

- 전송 시작 실패 알림은 길이 상한과 리댁션을 거친다. 스택 트레이스나 URL에 섞인 토큰이 TUI로 새지 않는다
- 상태 파일에 여러 프로세스가 쓸 때, 쓰기 직전 파일을 다시 읽어 더 새로운 **다른 세션**만 채택한다. 자기 세션은 메모리가 정본이다 (다른 세션의 페어링 유실 방지). 타임스탬프가 같으면 파일이 정본이다
- 상태 파일 쓰기 temp 이름을 pid + 인스턴스 id로 분리하고, 같은 프로세스의 쓰기는 경로별 큐로 직렬화한다 (동시 쓰기로 JSON이 깨지던 문제)

### Fixed

- Telegram 봇 토큰 리댁션이 `https://api.telegram.org/bot<token>/...` 형태(가장 흔한 유출 경로)를 놓치던 문제

## [0.6.0] - 2026-09-19

### Added

- **RoboClaw gRPC 사내망 전송 어댑터 (`robo_claw`)** — 외부망이 차단된 사내망 환경에서 사내 Flutter 메신저 앱인 `robo_claw_talk`와 gRPC 양방향 스트리밍(`ChatStream`)으로 통신할 수 있는 gRPC 서버를 호스팅한다
- `proto/messenger.proto` 스키마 연동 및 순수 정규화(`ChatMessage` ↔ `Envelope`) 계층
- 다중 인스턴스 포트 락 (`robo_claw-<port>.lock`)
- 피어 인증 토큰 검증 (`PI_ROBO_CLAW_TOKEN`) 및 Insecure 로컬 통신 지원
- 클라이언트 미접속 시 아웃바운드 메시지 버퍼링 및 접속 시 즉시 플러시
- 전송 Conformance 테스트 스위트에 `RoboClawTransport` 하네스 추가 및 전체 불변식 검증 (총 696개 테스트 통과)

## [0.5.0] - 2026-09-18


### Added

- `/connect version` (`--version`/`-v` 별칭) — 설치된 확장 버전·Node 버전·설치 경로를 표시한다. `/connect status`와 `/connect doctor`에도 버전 줄이 들어간다. pi가 확장 버전 getter를 제공하지 않아 설치된 `package.json`을 런타임에 읽는다

## [0.4.0] - 2026-09-18

### Added

- `bridge.remoteToolPolicy` (`unrestricted` | `read-only` | `no-tools`). 메신저에서 시작된 턴의 도구 사용을 제한한다. 로컬 턴에는 적용되지 않는다 (G1의 도구 정책 부분)
- `bridge.broadcast` (`progress`, `replies`). 자동 진행 카드/최종 답변 브로드캐스트를 끌 수 있다. 명시적 `/connect digest`는 항상 전송된다
- 리댁션 규칙 확장: PEM 개인키 블록, JWT, Discord 봇 토큰, npm 토큰, Bearer가 아닌 인증 헤더
- HTTP 요청·첨부 다운로드에 요청별 타임아웃(`AbortSignal.timeout`)
- **Telegram 전송**. 롱폴링, 4096 UTF-8 bytes, HTML, 토픽 스레드, `lock.ts` 재사용. `PI_TELEGRAM_TOKEN`
- **전송 conformance 키트** (`src/transports/transport-contract.test.ts`). Fake·Discord·Telegram이 같은 계약을 통과한다
- `bridge.remoteToolApproval: "each"` — 정책이 허용한 원격 도구도 로컬 터미널에서 확인받는다 (G1 완료)
- `bridge.rateLimit` — 신원별 토큰 버킷으로 원격 프롬프트/명령 폭주를 제한한다. 초과 안내는 분당 1회
- 감사 로그 — 페어링·해제·원격 명령을 메타데이터(`transport`/`identity`/이름)로만 기록한다
- 다이제스트 TODO 소스 — 어시스턴트 체크리스트를 `core/todo.ts`가 파싱한다
- 리플레이 하네스 — `core/transcript.ts`(리댁션 + `raw` 제거) + `transports/replay.ts`

### Fixed

- **송신 실패가 턴/브로드캐스트를 중단시키지 않는다.** 한 메시지나 한 대화가 거부되어도 나머지는 계속 전송되고, 실패는 메타데이터로만 로그에 남는다
- **게이트웨이 재연결이 HELLO 없이 영구 대기하지 않는다.** 매 연결마다 READY 데드라인을 다시 걸고, 초과 시 다음 백오프로 넘어간다
- **RESUME 성공(`RESUMED`)이 ready로 복귀**하고 재연결 예산을 리셋한다. 이전에는 상태가 `reconnecting`에 머물렀다
- Discord REST가 5xx와 네트워크 오류를 백오프로 재시도한다. 4xx는 재시도하지 않는다
- 페어링 시도는 코드 길이와 정확히 일치하는 숫자열만 소모시킨다. 잡담에 섞인 숫자가 코드를 잠그지 않는다

## [0.3.0] - 2026-09-18

긴 응답을 마크다운 구조 단위로 나누고, 길이를 플랫폼이 실제로 세는 단위로 계산한다.
**실제 Discord 왕복은 이 릴리스에서 처음 확인되었다** (텍스트·이미지 프롬프트, 진행 카드, 긴 답변 분할).

### Changed

- 긴 응답을 크기(2000자)로만 자르던 것을 마크다운 구조 기준으로 바꿨다. 헤딩 경계에서 먼저 자르고, 헤딩이 그 본문에서 떨어져 나가는 일이 없어진다. 코드 펜스는 펜스 자체가 한도를 넘지 않는 한 분할되지 않는다
- Discord 길이를 실제 단위(UTF-16 code unit)로 센다. 이모지 하나가 2단위를 쓰므로 더 이상 2000을 넘길 수 없다 (`TransportCapabilities.lengthUnit`에 `utf16` 추가)
- CRLF로 끝나는 줄이 `\r`과 `\n` 사이에서 잘리지 않는다
- 섹션 경계를 지키는 대가로 메시지 수가 최대 2배까지 늘 수 있다. `maxChunks`(기본 8)와 `[truncated: …]` 안내는 그대로다

### Added

- `src/core/markdown-blocks.ts` — 펜스 인식 CommonMark 블록 파서와 섹션 패킹. `chunkText`는 전송 한도 보증 안전망으로 남는다(`measureLength` 추가)
- 한도보다 긴 코드 블록은 조각마다 여는/닫는 펜스를 다시 붙여 각 메시지가 유효한 코드 블록이 된다. 이 경우에만 `join(chunks) === source`가 성립하지 않는다(코드 내용은 그대로)

## [0.2.0] - 2026-09-18

진행 표시와 긴 응답 처리를 추가한 기능 릴리스. **실제 Discord API 왕복은 여전히 미검증**이고,
모든 테스트는 봇 토큰·네트워크 없이 가짜 소켓과 가짜 fetch로 수행된다.

### Added

- 긴 응답을 전송 한도(2000자) 단위로 나누어 전송한다. 이전에는 최종 답변을 1200자 요약으로 보냈다
- `bridge.maxChunks`(기본 8, 1~50). 초과분은 조용히 버리지 않고 `[truncated: N more message(s) were not sent]`로 알린다
- 진행 카드가 도구 호출 없는 추론 구간에도 `thinking…`을 표시한다 (턴당 카드 1개, edit-in-place)
- Discord typing 표시 (선택적 `Transport.typing()`, 채널당 8초 스로틀). 실패해도 턴을 막지 않는다

### Fixed

- 미인증 상태의 채널 잡담에 봇이 페어링 안내로 응답하던 문제. 이제 봇을 호출했거나 DM일 때만 챌린지를 발급한다 (I7)
- Discord에서 봇 메시지에 답장(reply)만 한 경우 주소 지정으로 인정되지 않던 문제
- 첨부의 선언된 media type만 믿던 문제. 이제 응답이 실제로 준 content type으로 정책을 재검사한다 (I25)
- `PI_DISCORD_TOKEN`을 export한 셸에서 배선 테스트가 실제 게이트웨이를 열어 실패하던 문제

## [0.1.1-rc.1] - 2026-09-18

릴리스 파이프라인 검증용 프리릴리스. 기능 변경은 없다.
npm **trusted publishing(OIDC)** 으로 발행되며 `next` dist-tag를 쓴다 —
`latest`는 0.1.0 그대로다.

### Changed

- `release.yml`이 프리릴리스(`0.1.1-rc.1`처럼 하이픈 포함)를 `next` 태그로,
  정식 버전을 `latest`로 발행한다

## [0.1.0] - 2026-09-18

첫 공개 버전. Discord에서 실제로 사용할 수 있다. **실제 Discord API와의 왕복은
아직 검증되지 않았고, 테스트는 봇 토큰·네트워크 없이 가짜 소켓과 가짜 fetch로
수행된다.**

### Added

- pi 확장: `/connect` 로컬 명령 (`status`, `doctor`, `pair`, `digest`, `pause`, `resume`, `disconnect`, `config`)
- Discord 전송: 게이트웨이 v10 직접 구현 (HELLO / IDENTIFY / RESUME / 하트비트 / 지수 백오프 재접속), `discord.js` 등 봇 SDK 의존성 없음
- 전송 무관 코어: 라우팅, 페어링, 리댁션, UTF-8 안전 청킹, 전송별 마크다운 변환, 작업 다이제스트
- 페어링: 터미널 전용 6자리 코드, 시도 횟수 제한, 만료. 코드는 메신저로 전송되지 않는다
- 양방향 프롬프트: 유휴 시 즉시 주입, 실행 중에는 `steer`/`followUp`
- 이미지 첨부 전달: 호스트와 전송이 둘 다 지원할 때만, 다운로드한 실제 바이트로 크기 재검사
- 진행 카드: 턴당 메시지 하나를 제자리 갱신 (스로틀 + 편집 실패 시 폴백)
- 작업 다이제스트: 브랜치, 변경 파일(churn 순), 테스트 결과, 마지막 요청
- 단일 인스턴스 락: 봇 자격증명당 프로세스 하나 (`O_EXCL` 획득, 생존/만료 회수, 토큰 검증 해제)
- 상태 영속화: 신뢰·대기 코드·브로드캐스트 대상을 세션별로 격리해 저장, 원자적 쓰기, `chmod 600`
- 설정 파일 검증: 알 수 없는 키는 경고, 잘못된 값은 경로와 함께 오류 보고. 비밀값은 담을 수 없고 환경변수 이름만 저장
- 보안 불변식을 테스트로 고정: 코드 유출 금지, 프롬프트 본문 로그 금지, 송신 전 리댁션, 자기/타 봇 메시지 무시, `diagnose()`에 토큰 미포함

### Notes

- 런타임 의존성 0개. `@earendil-works/pi-coding-agent`만 peer dependency
- 386개 테스트, `tsc --noEmit` 통과
