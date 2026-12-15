# 아키텍처

## 1. 한 장 요약

```text
┌──────────────────────── src/index.ts (pi 어댑터, I/O 껍데기) ─────────────────────────┐
│  pi events ──► BridgeHost 구현 ──► Bridge                                             │
│  pi API   ◄── sendUserMessage / abort / notify ◄── Bridge                             │
└───────────────────────────────────────────────────────────────────────────────────────┘
                                        │
┌──────────────── src/bridge.ts (오케스트레이션, 순수 + 주입된 I/O) ───────────────────┐
│  onEnvelope ──► route() ──► applyAction() ──► send()/publish()                        │
│                 (core/router)   (commands, pairing)  (redact→blocks→render→chunk)     │
└───────────────────────────────────────────────────────────────────────────────────────┘
                                        │
┌────────────────────── src/core/* (완전 순수: pi도 네트워크도 모른다) ───────────────────────┐
│  types · router · commands · pairing · chunk · markdown-blocks                 │
│  markdown · redact · digest · message · work · text · notices · logger         │
│  tool-policy (원격 턴 도구 제한) · rate-limit · todo · transcript              │
│  status (푸터/doctor 렌더링) · start-failure (standby 판정)                     │
└────────────────────────────────────────────────────────────────────────────────┘
                                        │
┌──────────────── src/transports/* (유일한 I/O 경계) ─────────────────────────────────┐
│  discord · telegram · robo_claw (gRPC 사내망) · fake (테스트)                        │
└───────────────────────────────────────────────────────────────────────────────────────┘

```

**의존 방향은 항상 위→아래다.** `core`가 `bridge`를, `bridge`가 `index.ts`를 import 하면 설계 위반이다.

---

## 2. 전송 계약 (Adapter Contract)

메신저를 추가한다는 것은 `Transport` 하나를 구현한다는 뜻이다. 그 외에는 아무것도 바꾸지 않는다.

```ts
interface Transport {
  readonly id: string;                          // "telegram" | "discord" | ...
  readonly capabilities: TransportCapabilities;  // 길이/마크다운/스레드/편집 가능 여부
  start(handler: EnvelopeHandler): Promise<void>; // 수신 시작. handler로 Envelope 전달
  stop(): Promise<void>;                         // 멱등하게 정리
  send(message: OutboundMessage): Promise<SendReceipt>;
}
```

### 2.1 코어가 전송에 보장하는 것

전송 어댑터는 다음을 **직접 구현하지 않는다**. 브리지가 대신 처리한다.

- 본문 리댁션 (`redactSecrets`)
- 마크다운 변환 (전송의 `capabilities.markdown`에 맞춰)
- 길이 제한 청킹 (`capabilities.maxMessageLength`, `lengthUnit`)
  구조 인식 분할(`chunkMarkdown`)이 CommonMark 헤딩/펜스 경계를 먼저 찾고, 한도를 넘는 단일 블록만 크기 기준(`chunkText`)으로 다시 나뉜다
- 인증/페어링 판정
- 명령 파싱/실행
- 일시정지 상태 존중

즉 어댑터의 `send()`는 "바이트를 플랫폼에 넘긴다"만 하면 된다.

### 2.2 전송이 코어에 보장해야 하는 것

1. **`Envelope` 외의 필드를 만들지 않는다.** 플랫폼 고유 payload는 `raw`에만 넣는다.
2. **`isDirect`를 정확히 채운다.** DM/채널 구분이 addressing 정책의 유일한 근거다.
3. **`addressed`를 정확히 채운다.** 봇 멘션/답장 여부. 채널에서 오작동을 막는 핵심이다.
4. **자격증명은 환경변수에서 읽는다.** 설정 파일에는 env 변수 *이름*만 저장한다.
5. **`start()`는 백그라운드 리소스를 만들고, `stop()`은 그것을 정리한다.** `stop()`은 두 번 불려도 안전해야 한다.
6. **재연결/백오프는 어댑터 책임이다.** 코어는 재시도를 하지 않는다.
7. **첨부를 지원하려면 `fetchAttachment`를 구현해야 한다.** `capabilities.attachments: true`는 운반 가능 선언일 뿐이고, 실제 전달 여부는 브리지가 두 capability를 AND해서 결정한다. `mediaType`은 **선언값이 아니라 응답이 실제로 준 content type**을 보고해야 한다.
8. **conformance 테스트를 통과한다** (`src/transports/transport-contract.test.ts`, 아래 5장).
9. **진행 표시를 지원하려면 `typing()`을 구현한다.** 선택 멤버다. 브리지는 실패를 삼키고(베스트 에포트), 어댑터 스스로 호출 빈도를 제한해야 한다. `typing()`이 없으면 아무 일도 일어나지 않아야 한다.

### 2.3 capability 예시

| 전송 | maxMessageLength | lengthUnit | markdown | threads | edit |
| --- | --- | --- | --- | --- | --- |
| fake | 4000 | chars | markdown | false | false |
| discord | 2000 | utf16 | markdown | false | true |
| telegram | 4096 | bytes | html | true | true |
| robo_claw | 4000 | chars | markdown | false | false |
| slack | 4000 | chars | mrkdwn | true | true |


`lengthUnit`은 플랫폼이 길이를 세는 방식이다: `chars`는 code point, `utf16`은 UTF-16 code unit, `bytes`는 UTF-8 바이트. **Discord는 code unit을 세므로 이모지 하나가 2000자 중 2를 먹는다** — `chars`로 선언하면 이모지가 많은 답변이 플랫폼 한도를 넘긴다.

Discord는 스레드에서 `channel_id`가 스레드 자체의 id이므로 `conversationId`가 자동으로 분리된다. 별도 `threadId` 추적이 필요 없어 `threads: false`로 두었다(부모 채널과의 관계를 다루지 않는다는 뜻). `attachments: true`는 전송이 첨부를 **운반할 수 있다**는 뜻이며, 호스트가 그것을 모델에 전달할 수 있는지와는 별개다.

---

## 3. 코어 불변식 (Invariants)

변경 시 반드시 테스트를 함께 수정해야 하는 규칙들이다.

| # | 불변식 | 강제하는 테스트 |
| --- | --- | --- |
| I1 | 페어링 코드는 메신저로 절대 나가지 않는다. 로컬 터미널에만 표시된다. | `core/pairing.test.ts`, `bridge.test.ts` |
| I2 | 프롬프트 본문은 로그에 남지 않는다. | `bridge.test.ts` |
| I3 | 모든 송신 본문은 리댁션을 거친다. | `redact.test.ts`, `bridge.test.ts` |
| I4 | 청킹은 UTF-8 경계(서로게이트 쌍)를 깨지 않는다. | `chunk.test.ts` |
| I5 | 청크를 합치면 원문과 정확히 일치한다(손실·중복 없음). 한도보다 긴 펜스를 복구할 때만 펜스 마커가 반복된다 — 그 경우에도 코드 내용은 손실·중복·재배열되지 않는다. | `chunk.test.ts`, `markdown-blocks.test.ts` |
| I6 | 인증되지 않은 사용자의 메시지는 절대 프롬프트로 승격되지 않는다. | `router.test.ts`, `bridge.test.ts` |
| I7 | 미인증 상태에서 채널 잡담은 무시된다(무응답). | `router.test.ts`, `bridge.test.ts` |
| I8 | 명령은 에이전트가 바쁠 때도 처리된다. 프롬프트만 대기열로 간다. | `router.test.ts`, `bridge.test.ts` |
| I9 | 일시정지된 대화에는 프롬프트도 브로드캐스트도 전달되지 않는다. | `bridge.test.ts` |
| I10 | 설정 파일은 비밀값을 담을 수 없다(env 변수 이름만). | `config.test.ts` |
| I11 | 툴 인자/출력은 원격으로 전송되지 않는다(툴 이름만). | `index.ts` 설계 + 리뷰 |
| I12 | 신뢰 단위는 `transport:userId`다. 맨 userId로는 신뢰하지 않는다. | `bridge.test.ts` |
| I13 | 호스트와 전송이 **둘 다** 첨부를 지원할 때만 전달한다. 아니면 프롬프트를 지어내지 않고 거부한다. | `router.test.ts`, `bridge.test.ts` |
| I14 | 봇 자신과 다른 봇·웹훅의 메시지는 무시한다(무한 루프 방지). | `normalize.test.ts`, `discord/index.test.ts` |
| I15 | 봇 자격증명당 프로세스는 하나다. 시작 실패 시 락을 남기지 않는다. | `lock.test.ts`, `discord/index.test.ts` |
| I16 | 전송이 시작에 실패해도 세션은 죽지 않는다. 이유는 `doctor`에 노출된다. | `bridge.test.ts`, `index.test.ts` |
| I17 | 신뢰·일시정지·브로드캐스트 대상은 세션별로 격리된다. | `file-store.test.ts`, `index.test.ts` |
| I18 | `diagnose()`는 토큰을 포함하지 않는다. | `discord/index.test.ts`, `lock.test.ts` |
| I19 | 첨부 크기는 선언값이 아니라 다운로드한 바이트로 검사한다. | `bridge.test.ts`, `discord/index.test.ts` |
| I20 | 진행 상황은 턴당 메시지 하나를 갱신한다. 툴 호출마다 새 메시지를 보내지 않는다. | `bridge.test.ts` |
| I21 | 편집이 거부되면 새 메시지로 폴백하며, 카드 핸들은 재사용되지 않는다. | `bridge.test.ts` |
| I22 | 한 번의 송신 본문은 `maxChunks`개를 넘지 않는다. 초과분은 조용히 버리지 않고 잘렸다고 알린다. | `chunk.test.ts`, `bridge.test.ts` |
| I23 | 툴 이벤트가 없는 추론 구간에도 "thinking…" 카드가 표시된다. | `progress.test.ts`, `bridge.test.ts` |
| I24 | `typing()` 실패는 턴을 실패시키지 않는다. 없거나 거부되면 그냥 진행한다. | `bridge.test.ts`, `discord/index.test.ts` |
| I25 | 첨부의 media type은 선언값이 아니라 실제로 받은 바이트의 content type으로 재검사한다. | `bridge.test.ts`, `discord/index.test.ts` |
| I26 | 메시지 경계는 섹션 경계에 맞춘다. 헤딩은 그 본문과 분리되지 않는다(헤딩만 남은 메시지를 만들지 않는다). | `markdown-blocks.test.ts`, `bridge.test.ts` |
| I27 | 펜스 자체가 한도를 넘지 않는 한 코드 펜스는 분할되지 않는다. | `markdown-blocks.test.ts` |
| I28 | 한도를 넘는 펜스는 조각마다 여는/닫는 펜스를 다시 붙여 각 메시지가 그 자체로 유효한 코드 블록이 되게 한다. | `markdown-blocks.test.ts` |
| I29 | 줄바꿈은 `\r`과 `\n` 사이에서 잘리지 않는다(CRLF가 두 메시지로 갈라지지 않는다). | `chunk.test.ts` |
| I30 | 송신 실패는 격리된다. 한 메시지/한 대화가 거부되어도 턴과 나머지 브로드캐스트는 계속되고, 실패는 메타데이터로만 로그에 남는다. | `bridge.test.ts` |
| I31 | 게이트웨이는 매 연결마다 HELLO/READY 데드라인을 다시 건다(재연결 무한 대기 금지). RESUME 성공(`RESUMED`)은 ready로 복귀하고 재연결 예산을 리셋한다. | `gateway.test.ts` |
| I32 | HTTP와 첨부 다운로드에는 요청별 타임아웃이 있고, 5xx·네트워크 오류는 백오프로 재시도하되 4xx는 재시도하지 않는다. | `rest.test.ts`, `discord/index.test.ts` |
| I33 | 페어링 시도는 코드 길이와 정확히 일치하는 숫자열만 소모시킨다(잡담이 코드를 잠그지 않는다). | `pairing.test.ts` |
| I34 | 메신저에서 시작된 턴에만 `remoteToolPolicy`가 적용된다. 로컬 턴의 도구 집합은 바뀌지 않는다. | `tool-policy.test.ts`, `index.test.ts` |
| I35 | `broadcast`가 꺼진 종류는 자동 전송하지 않는다(진행 카드/최종 답변). 명시적 `/connect digest`는 항상 전송한다. | `bridge.test.ts` |
| I36 | 리댁션 로그에는 규칙 이름만 남고 매치된 비밀값은 남지 않는다. | `bridge.test.ts` |
| I37 | 원격 입력은 신원별 토큰 버킷으로 제한된다. 프롬프트와 명령은 별도 버킷이며, 초과 시 안내는 분당 1회만 보낸다. | `rate-limit.test.ts`, `bridge.test.ts` |
| I38 | 런타임 진단 로그는 페어링·해제·원격 명령의 전송 종류와 명령 이름을 기록한다. 사용자·봇 식별자, 본문과 인자는 출력에서 제외한다. | `bridge.test.ts`, `core/logger.test.ts` |
| I39 | `remoteToolApproval: "each"`이면 정책이 허용한 원격 도구도 로컬 확인을 받고, 거절되면 실행되지 않는다. 로컬 턴은 확인을 받지 않는다. | `tool-policy.test.ts`, `index.test.ts` |
| I40 | Telegram 업데이트는 순수 정규화를 거치며, 봇 자신/다른 봇 메시지와 다른 봇을 향한 명령은 무시한다. | `telegram/normalize.test.ts` |
| I41 | 모든 전송은 conformance 키트를 통과한다(시작 전 send 거부, stop 멱등, 실패 표면화, editKey 편집, 미지원 threadId 수용, 토큰 비노출). | `transport-contract.test.ts` |
| I42 | transcript 기록은 리댁션을 거치고 `raw` 플랫폼 payload를 버린다. 재생 시 잘못된 줄은 경고와 함께 무시한다. | `transcript.test.ts`, `replay.test.ts` |
| I43 | 다른 pi 프로세스가 보유한 자격증명은 **실패가 아니라 `standby`다.** 자동 알림은 없으며 푸터·`diagnostics()`만 `standby`를 보고한다. | `start-failure.test.ts`, `bridge.test.ts`, `index.test.ts` |
| I44 | `standby` 전송은 `runningTransportIds`에 포함되지 않는다(푸터·상태 보고가 실행 중인 것처럼 표시하지 않는다). 락이 풀리면 재시도로 인수하고, 인수 시 호스트에 상태 변경을 알린다. 브리지가 멈추면 타이머가 취소되고 **진행 중이던 인수는 자격증명을 반납**한다(락 누수 금지). | `bridge.test.ts`, `index.test.ts` |
| I45 | 시작 실패 알림은 리댁션 + 공백 정규화 + 길이 상한(160자)을 거친다. 원문 스택/URL 토큰이 TUI로 새지 않는다. | `start-failure.test.ts`, `redact.test.ts` |
| I46 | 프로세스 간 파일 락으로 상태 파일 읽기·병합·교체를 직렬화한다. 더 새로운 외부 세션을 채택하며, 타임스탬프가 같으면 파일 기록을 사용한다. 자기 세션은 메모리 상태를 기록한다. | `file-store.test.ts` |
| I47 | 상태 파일 쓰기는 원자적이다. temp 파일 이름은 pid + 인스턴스 id로 유일하고, 같은 프로세스의 쓰기는 경로별 큐로 직렬화한다(동시 쓰기가 JSON을 깨뜨리지 않는다). | `file-store.test.ts` |
| I48 | 기본 실행은 확장의 콘솔 로그를 내지 않는다. 정상 대기·인수는 푸터로만 표시하고, standby 전송에는 저장된 대화로 자동 발행하지 않는다. 런타임 연결·송신 장애는 연속 실패당 한 번만 알리고, 복구 시 알림 제한을 해제한다. 상세 로그는 `PI_BOT_CONNECT_DEBUG=1`에서만 켠다. | `operator-notices.test.ts`, `bridge.test.ts`, `gateway.test.ts`, `telegram/index.test.ts` |
| I49 | 비동기 상태 파일 쓰기가 실패하면 침묵하지 않는다. 실패 전이당 짧은 알림을 보내고 `/connect doctor`를 unhealthy로 표시하며, 이후 성공하면 실패 상태를 해제한다. 오류 원문은 알림에 넣지 않는다. | `file-store.test.ts`, `index.test.ts`, `status.test.ts` |
| I50 | RoboClaw는 기본 `127.0.0.1`에만 바인딩한다. 비루프백 바인딩은 `allowInsecure` 설정과 무관하게 피어 토큰이 없으면 거부한다. | `robo_claw/index.test.ts` |
| I51 | RoboClaw의 한 스트림에서 온 메시지는 도착 순서대로 직렬 처리된다. 페어링 시도는 전용 레이트 버킷으로 제한되고, 같은 신선한 코드는 한 대화에서 한 번만 터미널에 표시된다. | `robo_claw/index.test.ts`, `bridge.test.ts` |
| I52 | 일시정지·대기열·스냅샷 대상 키는 `transport:conversationId[#threadId]` 하나로 통일된다(Telegram 토픽별 일시정지). | `bridge.test.ts` |
| I53 | 원격 툴 정책은 브리지가 pi에 전달한 프롬프트와 정확히 일치하는 사용자 메시지 턴에만 적용되고, 다른 확장이 주입한 입력과 로컬 입력에는 적용되지 않는다. | `index.test.ts` |

---

## 4. 테스트 전략

### 4.1 계층별 테스트

| 계층 | 방식 |
| --- | --- |
| `core/*` | 순수 함수 단위 테스트. 결정적 rng/clock 주입 |
| `bridge.ts` | `FakeTransport` + `FakeHost`로 전 구간 시나리오 |
| `config.ts` | 신뢰할 수 없는 JSON 검증 테이블 테스트 |
| `index.ts` | 타입체크 + 배선 테스트(가짜 `ExtensionAPI`로 팩토리 구동). **커버리지 제외** |
| `transports/*` | 계약 conformance + 플랫폼별 payload fixture |

### 4.2 결정성 확보 방법

시간과 난수를 전부 주입한다. 코어에는 `Date.now()`나 `Math.random()`이 단 한 곳도 없다.

```ts
// 코어
route({ ..., now: input.now, random: input.random });

// 테스트
const decision = decidePairing({ ..., now: 10, random: digitSequence("987654") });
```

### 4.3 커버리지 제외 대상과 이유

- `src/index.ts` — pi API 호출만 하는 껍데기. 로직이 들어가면 그 로직을 코어로 옮겨야 한다.
- `src/transports/index.ts` — transport 팩토리 레지스트리(설정·env → `Transport` 생성). 로직은 각 팩토리와 어댑터에 둔다.

`vitest.config.ts`의 `coverage.exclude`에 명시되어 있다. **제외 목록에 파일을 추가하려면 그 파일에서 로직을 코어로 옮기는 것이 먼저다.**

### 4.4 왜 `FakeTransport`가 제품에 포함되는가

`src/transports/fake.ts`는 테스트 전용이 아니라 **개발 도구**다.

- 봇 토큰 없이 전 구간 동작 확인
- 신규 어댑터 개발 시 기준 구현(reference implementation)
- record/replay 하네스의 기반 (v2 로드맵)

따라서 `src/`에 두고 타입체크 대상에 포함한다.

---

## 5. 전송 어댑터 수용 체크리스트 (Conformance)

새 어댑터는 다음을 모두 만족해야 머지 가능하다. (v1에서 `src/transports/transport-contract.test.ts`로 자동화한다)

#### 계약
- [ ] `id`가 소문자 단일 토큰이다
- [ ] `capabilities`가 실제 플랫폼 한계와 일치한다 (상한을 실제보다 크게 잡으면 메시지가 잘린다)
- [ ] `start()` 전에 `send()`를 호출하면 명확한 에러를 던진다
- [ ] `stop()`을 두 번 호출해도 안전하다
- [ ] `stop()` 이후 수신 핸들러가 더 이상 호출되지 않는다

#### Envelope 정규화
- [ ] 자기 자신이 보낸 메시지를 무시한다 (봇 루프 방지)
- [ ] `isDirect`가 DM/채널을 정확히 구분한다
- [ ] `addressed`가 멘션/답장을 반영한다
- [ ] `conversationId`가 스레드까지 구분한다 (스레드별 라우팅이 필요할 때)
- [ ] `timestamp`가 플랫폼 시간 기준으로 채워진다
- [ ] 첨부는 `ref`만 넘기고 본문을 즉시 다운로드하지 않는다

#### 전송
- [ ] `OutboundMessage.editKey`가 있으면 새 메시지 대신 편집한다 (capability가 `edit: true`일 때)
- [ ] `threadId`를 지원하면 반영하고, 아니면 무시한다 (에러 금지)

#### 보안/운영
- [ ] 자격증명은 env 변수에서만 읽는다
- [ ] 토큰/원문 payload를 로그에 남기지 않는다
- [ ] 레이트리밋/재연결에 백오프가 있다
- [ ] 단일 인스턴스 락을 존중한다 (폴링/게이트웨이형 전송). 시작 실패 시 락을 반드시 해제한다
- [ ] 락 보유는 `LockHeldError(path, holder)`로 던진다 (`new Error("another pi process ...")` 금지). 브리지가 `standby`로 분류하는 근거다
- [ ] `stop()`은 시작 전 상태에서도 안전하다. 자동 인수는 `start()`를 다시 호출하므로 재호출 가능해야 한다
- [ ] 자기 자신과 다른 봇의 메시지를 무시한다 (`author.bot`, `webhook_id`)
- [ ] 자격증명 검증을 먼저 한다. 잘못된 토큰은 소켓/폴링을 열기 전에 실패한다
- [ ] `diagnose()`가 있고 토큰을 포함하지 않는다
- [ ] `send()`가 시작 전이면 명확히 throw한다
- [ ] 게이트웨이/폴링 연결에 READY 타임아웃이 있다 (무한 대기 금지)
- [ ] 첨부를 지원하면 `fetchAttachment`가 자체 크기 상한을 적용하고, 선언 크기가 아니라 실제 바이트로 검사한다
- [ ] `fetchAttachment`의 `mediaType`은 응답 헤더에서 읽고, 없으면 선언값으로 폴백한다
- [ ] `typing()`을 구현했다면 스스로 호출 빈도를 제한하고, 실패해도 전송을 막지 않는다

---

## 6. 원격 명령 추가 절차

1. `src/core/commands.ts`의 `REMOTE_COMMANDS`에 스펙 추가
   - `name`, `summary`, `usage?`, `run(args, ctx)`
   - 부작용은 **문자열이 아니라 `effect`로 반환**한다 (`pause|resume|abort|disconnect`)
2. 별칭이 필요하면 `ALIASES`에 추가
3. `commands.test.ts`에 테스트 추가 (도움말 노출 + effect + 인자 없음)
4. 브리지에서 새로운 effect를 처리해야 하면 `bridge.ts`의 `runCommand`에 분기 추가 + `bridge.test.ts`에 시나리오

**규칙**: 명령은 I/O를 하지 않는다. `RemoteCommandResult`를 반환하고, 실제 동작은 브리지가 한다.

---

## 7. 설정 파일 스키마

경로 (프로젝트가 전역을 덮어쓴다):

```text
~/.pi/agent/bot-connect.json      # 전역
<project>/.pi/bot-connect.json    # 프로젝트
```

`PI_BOT_CONNECT_CONFIG=<path>`가 설정되면 위 탐색을 **건너뛰고** 그 파일만 읽는다. 테스트/CI용이며, 개발자의 전역 설정이 테스트에 새어 들어오는 것을 막는다.

```jsonc
{
  "bridge": {
    "localCommand": "connect",        // 로컬 슬래시 명령 이름
    "remotePrefixes": ["/", "connect ", "bot "],
    "botUsername": "piBot",           // @멘션 addressing용
    "busyDelivery": "followUp",       // "steer" | "followUp"
    "pairingTtlMs": 300000,           // 10000 ~ 86400000
    "pairingDigits": 6,               // 4 ~ 10
    "pairingMaxAttempts": 3,          // 1 ~ 10
    "allowUsers": ["telegram:42"],    // transport:userId 사전 신뢰
    "requirePairing": true,
    "requireAddressing": true,        // 채널에서는 봇 호출 시에만 반응
    "digest": { "maxLength": 1500 },   // 100 ~ 10000
    // 첨부 전달 정책. allowedMediaTypes에 없는 종류는 명시적으로 거부된다.
    "attachments": {
      "allowedMediaTypes": ["image/png", "image/jpeg", "image/gif", "image/webp"],
      "maxCount": 4,                 // 1 ~ 10
      "maxBytes": 8388608            // 1024 ~ 52428800
    },
    // 메신저에서 시작된 턴의 도구 정책. "unrestricted" | "read-only" | "no-tools"
    // 로컬에서 입력한 턴에는 적용되지 않는다.
    "remoteToolPolicy": "unrestricted",
    // 정책이 허용한 원격 도구도 로컬에서 확인받는다. "off" | "each"
    "remoteToolApproval": "off",
    // 신원별 원격 입력 제한. 0이면 비활성. 프롬프트/명령은 별도 버킷이다.
    "rateLimit": { "promptsPerMinute": 30, "commandsPerMinute": 60 },
    // 자동 브로드캐스트 정책. `progress`는 진행 카드, `replies`는 최종 답변.
    // 명시적 `/connect digest`는 이 설정과 무관하게 전송된다.
    "broadcast": { "progress": true, "replies": true },
    "progressMinIntervalMs": 1000,     // 0 ~ 60000. 턴 안에서 진행 카드 갱신 최소 간격
    "maxChunks": 8                     // 1 ~ 50. 한 번의 송신이 만들 수 있는 최대 메시지 수. 초과분은 잘렸다고 알린다
  },
  "transports": {
    // 전송별 설정. 비밀값 금지, env 변수 이름만.
    "discord": {
      // 생략 가능. 기본값은 PI_DISCORD_TOKEN.
      "tokenEnv": "PI_DISCORD_TOKEN",
      // false면 토큰이 없어도 조용히 건너뜀. true면 설정 오류로 보고됨.
      "enabled": true,
      // 락 만료(ms). 다른 호스트의 락은 이 시간이 지나야 회수된다.
      "lockStaleMs": 900000
    },
    "telegram": { "tokenEnv": "PI_TELEGRAM_TOKEN" }
  }
}
```

검증 결과는 오류(거부)와 경고(무시)로 나뉘며, 둘 다 로컬에 표시된다 (`config.test.ts` 참조).

### 7.1 여러 pi 프로세스가 동시에 실행될 때

메신저 플랫폼은 자격증명당 소비자 하나만 허용한다. 락(`lock.ts`)이 그 불변식을 지키고, 나머지 프로세스는 **standby** 상태가 된다.

| 상황 | 이전 | 지금 |
| --- | --- | --- |
| 두 번째 pi 시작 | `discord failed to start: another pi process already holds this Discord bot (pid 86946 on gram15 (held for 0m)); Discord allows only one gateway session per bot token` (165자, error) | 자동 알림·콘솔 출력 없음 (푸터에만 standby) |
| 푸터 상태 | `bot-connect: discord` (실행 중인 것처럼) | `bot-connect: standby (discord)` |
| `/connect doctor` | `error` | `standby` + `retrying every 15s` (healthy 판정은 그대로) |
| 다른 프로세스가 종료 | 다시 시작할 때까지 원격 제어 불가 | 최대 15초 안에 자동 인수(푸터 갱신, 자동 알림 없음) |

동작 규칙:

- 인수 재시도는 **락 보유(`standby`)에만** 적용된다. 잘못된 토큰 같은 오류는 재시도하지 않는다(같은 실패를 반복할 뿐이다).
- 대기·인수는 알림을 보내지 않고, 대기 전송에는 자동 진행 카드나 답변을 보내지 않는다. 연결 장애(Discord 재연결 예산 소진, Telegram 폴링 연속 3회 실패)나 송신 장애는 실패 구간당 한 번만 짧게 알린다. 성공적으로 복구되면 다음 장애를 다시 알릴 수 있다. 비동기 상태 저장 실패도 한 번 알리고 doctor에 표시한다.
- 실패한 재시도는 계속 standby로 남고, 인수에 성공하면 상태가 `running`으로 바뀌며 푸터가 갱신된다 (`host.onTransportStateChange`).
- 상태 파일은 프로세스끼리 공유된다. 쓰기 락을 획득한 뒤 파일을 읽고 **다른 세션**의 더 새로운 상태를 병합한 다음 교체한다 (I46).

---

## 8. 보안 모델

| 자산 | 보호 방식 |
| --- | --- |
| 봇 토큰 | 환경변수만. 설정 파일에는 변수 *이름*만. 로그 금지 |
| 세션 제어 권한 | `allowUsers` 사전 신뢰 또는 터미널 전용 코드 페어링 |
| 코드 유출 | 코드는 메신저로 전송되지 않는다. TTL + 시도 횟수 제한 |
| 대화 내용 | 송신 전 리댁션. 툴 인자/출력은 전송하지 않음 |
| 채널 오작동 | `requireAddressing` 기본 true. 미인증 메시지는 무응답 |
| 무인증 페어링 시도 | 전용 레이트 버킷으로 제한. 코드는 TTL·시도 횟수 제한, 같은 코드 재알림 금지 |
| RoboClaw 바인딩 | 기본 `127.0.0.1`. 비루프백은 `allowInsecure`와 무관하게 피어 토큰 필수. gRPC는 평문이므로 허용목록 사내망에만 노출 |
| 프롬프트 인젝션 | 메신저 텍스트는 신뢰할 수 없는 입력이다. `remoteToolPolicy`가 **브리지가 주입한 프롬프트 턴에만** 적용되고, `remoteToolApproval: "each"`면 로컬 터미널에서 매 호출을 확인받는다 |

**신뢰 경계**: 메신저는 신뢰 경계 밖이다. E2E 암호화 없음. 이 사실을 README와 `docs/`에 유지한다.

---

## 9. 알려진 미해결 과제

| # | 과제 | 설명 |
| --- | --- | --- |
| G1 | ~~프롬프트 인젝션~~ | ✅ 완료 — `remoteToolPolicy`가 원격 턴의 도구를 제한하고, `remoteToolApproval: "each"`가 로컬 확인을 받는다(`core/tool-policy.ts`) |
| G2 | 맥락 병합의 정의 | 원격 턴을 로컬 TUI에 어떻게 "보이게" 할지. `pi.appendEntry` + `registerEntryRenderer` 후보 |
| G3 | 다중 세션 | 단일 봇 + 다중 세션 라우팅은 별도 브로커 프로세스가 필요. 설계 미정 (v4) |
| G4 | ~~진행 상황 편집~~ | ✅ 완료 — `Bridge.publishProgress`가 턴당 카드 1개를 스로틀·편집하고, 실패 시 새 메시지로 폴백 |
| G5 | ~~리플레이 하네스~~ | ✅ 완료 — `core/transcript.ts` + `transports/replay.ts`. 기록은 리댁션·`raw` 제거 |
| G6 | ~~단일 인스턴스 락~~ | ✅ 완료 — `src/lock.ts`. 배타적 하드 링크 획득, 생존/만료 회수, 토큰 검증 해제 |
| G7 | 세션 복원 | ✅ 완료 — `FileBridgeStore`가 세션 id로 스코프해 `pi --continue`에서 신뢰가 유지된다 |
| G8 | ~~첨부(이미지) 전달~~ | ✅ 완료 — `Transport.fetchAttachment` + `bridge.attachmentPolicy`가 두 capability를 AND |
| G9 | ~~다이제스트 데이터 소스~~ | ✅ 완료 — 브랜치/변경 파일/테스트 결과 + 어시스턴트 체크리스트 TODO(`core/todo.ts`) |
| G10 | Slack 타이핑/리액션 | 플랫폼 제약. 어댑터별 fallback 필요 |
| G11 | ~~한도를 넘는 펜스 복구~~ | ✅ 완료 — `repairFence`가 조각마다 펜스를 다시 열고 닫는다. I5의 예외로 문서화 |
| G12 | ~~Discord 길이 계산이 UTF-16이 아니다~~ | ✅ 완료 — `lengthUnit: "utf16"`. 이모지가 2000단위 중 2를 쓴다 |

---

## 10. 성능/운영 노트

- 브로드캐스트는 채팅·토픽별 순서로 발행하며 대화마다 독립적으로 처리한다. 실행 중 작업 하나와 대기 작업 최대 8개를 유지한다. 일시정지 상태도 같은 `transport:conversationId[#threadId]` 키를 쓴다.
- 같은 턴의 연속된 대기 진행 업데이트는 최신 건으로 합친다. 편집을 지원하는 전송은 채팅·토픽별 진행 카드를 갱신한다.
- RoboClaw는 한 스트림의 수신 메시지를 도착 순서대로 직렬 처리하고, 스트림이 끝나거나 오류가 나면 활성 목록에서 제거한 뒤 다음 클라이언트를 위해 아웃바운드를 버퍼링한다.
- 연결 해제는 해당 대화의 대기 발행, 후속 청크, 진행 중인 Discord·Telegram 요청과 재시도를 취소한다. 플랫폼이 이미 받은 요청은 처리될 수 있다.
- **툴 이름만 전송**한다. 인자/출력은 절대 보내지 않는다.
- **`sendUserMessage`는 스트리밍 중 `deliverAs` 없이 호출하면 throw**한다. 어댑터에 레이스 가드를 두었다.
- **standby 재시도 타이머는 `unref()`한다.** 인수 대기 때문에 pi 프로세스가 살아남으면 안 된다. 브리지가 멈추면 타이머도 취소된다.
