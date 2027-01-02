---
spec_id: SPEC-170
title: Test Specification
version: 2.27.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
  - SPEC-030
  - SPEC-040
  - SPEC-050
  - SPEC-060
  - SPEC-070
  - SPEC-080
  - SPEC-090
  - SPEC-100
  - SPEC-110
  - SPEC-120
  - SPEC-130
  - SPEC-140
  - SPEC-150
  - SPEC-160
related_specs:
  - SPEC-180
  - SPEC-190
  - SPEC-200
---

# 170 Test Specification

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形に対するTest Architecture、Test Level、Test Responsibility、Test Case Contract、Test Data / Fixture、Provider Test Double、Fault Injection、Concurrency Test、Coverage、Flaky Test Policy、および上流Canonical RuleへのTraceabilityを定義する。

本書は **Test Architecture / Test Responsibility / Test Case Contract / Test Data / Fixture / Provider Test Double / Fault Injection / Concurrency Test / Coverage / TraceabilityのCanonical Owner** である。

本書は上流Canonical Ownerが定義したDomain State、Business Rule、API endpoint、Database schema、Authentication / Authorization、Payment / Refund、Ticket / QR / Check-in、Karaoke、Goods、Notification、Administrator / Staff、Security、Reliability、Observability / Auditを変更しない。Testを容易にする目的で次を行ってはならない。

- Browser / React SPAからBusiness Databaseを直接更新するTest-only architectureを本番経路の代替として扱う。
- Unit fakeだけでPostgreSQL constraint、transaction race、lock semantics、Provider resultを保証済みとみなす。
- E2Eだけでcritical invariantを保証済みとみなす。
- ProductionのCSPRNG、QR cryptography、Authentication、Webhook signature、CSRF、Authorization、DB constraintをTest都合で弱化する。
- `request_id` をIdempotency AuthorityまたはBusiness Causeへ昇格する。
- Provider `UNKNOWN_RESULT`を成功または失敗へ推測する。
- `CONFLICT_LOSER`を内部障害へ読み替える。
- Product retryとTest runner retryを混同する。
- Production Secret、Production Provider credential、Production Business dataをTestへ使用する。
- `UCR-130-005` のみで要求されているoperational indexを、現行Canonical contractとしてTestする。

本書はMVP、Step1、Step2、初期リリース等の実装段階でTest responsibilityを分断しない。長期運用される完成システムを対象とする。

---

## 2. System Boundary

Test対象のSystem Boundaryは上流どおり次とする。

```text
Browser
  -> React SPA / Cloudflare Pages
  -> Hono API / Railway
  -> Neon PostgreSQL

Authentication = Neon Auth
Payment = Stripe Checkout / Webhook
Email Provider = Zoho ZeptoMail
Email Rendering = React Email
ORM / Driver = Drizzle ORM / pg
Web <-> API = Hono RPC
Runtime Validation = Zod
Business updates = Hono API only
```

Business DatabaseはOrder / Ticket / Reservation / Goods / Check-in / Notification RequestのSystem of Recordである。Test harnessは別System of Recordを導入してはならない。

---

## 3. 依存仕様と採用理由

| Spec | SPEC-170が直接利用するCanonical contract |
|---|---|
| `SPEC-000` | Canonical Owner、`depends_on`、正式仕様と実装範囲の分離、Upstream Change Request、AI実装容易性 |
| `SPEC-010` | System Boundary、Actor、System of Record、`INV-010-01〜10` |
| `SPEC-020` | `FR-*`。機能要件単位のTest coverage対象 |
| `SPEC-030` | Domain State、`BR-*`、`DI-030-*`。state transition / invariant / property test入力 |
| `SPEC-040` | `UF-*`。Browser journey / pending / retry / recovery outcome入力 |
| `SPEC-050` | `PG-*`、Route、Screen State。一般利用者E2E入力 |
| `SPEC-060` | `AR-*`、Role / Capability / Ownership / last Administrator / Fail Closed |
| `SPEC-070` | `PAY-*`、Checkout / Payment / Webhook / Refund / Business Cause / Provider result unknown |
| `SPEC-080` | `TQR-*`、QR format / protection boundary / consume-once / check-in concurrency |
| `SPEC-090` | `KRK-*`、15分利用 + 5分整備、45分Hold、30分Payment Deadline、5分Safety Buffer、no resale、check-in window |
| `SPEC-100` | `DB-*`、physical schema、named constraint、`READ COMMITTED`、lock / advisory lock / `SKIP LOCKED` / migration |
| `SPEC-110` | `API-*`、route / method / Operation ID、Hono RPC、Zod、HTTP status、error envelope、idempotency |
| `SPEC-120` | `EML-*`、Notification / Email Job / Attempt、ZeptoMail、120秒claim、Unknown Resultの再送禁止と22時間照合期限、ZeptoMail webhook |
| `SPEC-130` | `ADM-*` / `STF-*` / `OPS-*`、Admin / Staff routeとUX、Admin/Staff Handoff semantics、recovery wiring |
| `SPEC-140` | `SEC-*`、Security Control、Fail Closed、CSRF/CORS/XSS/headers、Secret、QR crypto、Webhook replay、rate limit |
| `SPEC-150` | `REL-*`、failure class、timeout、retry/backoff/jitter/budget、unknown result、reconciliation、recovery、canonical recovery command mapping |
| `SPEC-160` | `OBS-*`、structured log、correlation、Audit Event、Metric、Alert、Sampling、Retention、Redaction |

`SPEC-180` は本書をdeployment gateへ接続する下流仕様、`SPEC-190` は本書をAI開発手順へ接続する下流仕様、`SPEC-200` は本書のTest evidenceをsystem acceptanceへ接続する下流仕様である。

### 3.1 Canonical operation family

`UCR-130-001` / `002` / `003` / `004` / `006` および `UCR-150-001` / `UCR-150-002` が要求したCapability、Admin API、read / filter contract、Goods Handoff preview / manage、Recovery command、Recovery UI actionはCanonical化済みであり、現行Canonical operation familyとしてTest catalogへ登録する。`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` として、speculative indexをTest期待値にしない。

### 3.2 SPEC-110 Operation ID completeness

`SPEC-110 v1.1.0` は §41 / §46〜§48 の全canonical routeへ一意な `API-*` Operation IDを付与し、Operation IDのCanonical Ownerである。したがって `UCR-170-001` は `INCORPORATED`（Operation ID completeness gapは `SPEC-110` 側で解消済み）であり、method + pathのfallbackでTestを代替するrouteはない。全current operationはOperation IDベースのAPI contract Test / traceability / observability correlation対象とする。route table差分検出のcontract testは維持するが、UCR-only routeをexpected catalogへ入れない。

---

# Part I — Test Architecture

## 4. Canonical Terms

| Term | 意味 |
|---|---|
| Test Rule | 本書の `TST-*` で識別するNormative test requirement |
| Test Case | 実行可能な1つの検証。`TC-*` IDを持つ |
| SUT | 当該Test levelで直接検証するSystem Under Test |
| Real Component | Test中に本物の実装 / engine / protocol semanticsを使うcomponent |
| Test Double | Provider contract surfaceを再現するfake / stub / simulator。Provider内部実装の模倣ではない |
| Fault Point | Test専用hookにより特定failureを決定論的に発生させる境界 |
| Deterministic Clock | Testから現在時刻とtimer advanceを制御できるclock abstraction |
| Business Cause | 上流が定義する、同一Domain effectを最大1回に収束させる原因 |
| Critical Test | System Invariant、money、entitlement、authorization、security、concurrency、recovery、audit atomicityを検証するTest |
| Gating Suite | Merge / deployment可否を決定するTest group |
| Provider Contract Smoke | nonproduction credentialを使いProvider contractの最小surfaceを確認する分離suite |
| Flaky | 同一code / fixture / seedで、原因となる仕様上の非決定性なしにpass/failが変動するTest |

## 5. Rule ID体系

| Prefix | Category |
|---|---|
| `TST-GEN-*` | Test general / architecture |
| `TST-UNT-*` | Unit Test |
| `TST-INT-*` | Integration Test |
| `TST-API-*` | API contract |
| `TST-DB-*` | Database / migration / transaction / constraint |
| `TST-E2E-*` | Browser E2E |
| `TST-AUTH-*` | Authentication / Authorization |
| `TST-PAY-*` | Payment / Refund |
| `TST-TQR-*` | Ticket / QR / Check-in |
| `TST-KRK-*` | Karaoke |
| `TST-GDS-*` | Goods |
| `TST-EML-*` | Notification / ZeptoMail |
| `TST-SEC-*` | Security |
| `TST-RLM-*` | Rate limit |
| `TST-SEED-*` | Initial data seeding |
| `TST-REL-*` | Reliability / retry / unknown result |
| `TST-REC-*` | Reconciliation / recovery |
| `TST-OBS-*` | Log / Metric / Alert / Audit Event |
| `TST-CON-*` | Concurrency / race |
| `TST-IDM-*` | Idempotency |
| `TST-PRV-*` | Provider integration / simulator / smoke |
| `TST-DAT-*` | Test data / fixture / clock / randomness |
| `TST-FLT-*` | Fault injection |
| `TST-COV-*` | Coverage |
| `TST-TRC-*` | Traceability |
| `TST-FLK-*` | Test retry / flaky policy |

Test Case IDは次とする。

```text
TC-<test-rule-id-without-TST-prefix>-<3-digit-sequence>
```

例:

```text
TC-DB-023-001
TC-CON-004-002
TC-INV-010-05-003
```

System Invariant専用Caseは可読性のため `TC-INV-010-XX-NNN` を使用してよい。

**TST-GEN-001:** Test Rule ID / Test Case IDはrepository内で一意とし、別意味へ再利用しない。

## 6. Test objective

Test suiteは少なくとも次を証明する。

1. 上流Canonical Ruleどおりの正常動作が成立する。
2. 不正入力、権限不足、期限境界、Provider失敗、DB失敗、response lossで禁止side effectが発生しない。
3. DB constraint / lock / transactionに依存するInvariantは実PostgreSQL semanticsで成立する。
4. 同一Business Causeへの並行実行 / retry / replayが既存結果へ収束する。
5. `UNKNOWN_RESULT` をblind retryせずauthority reconciliationへ移行できる。
6. Security Controlを評価できない場合にFail Closedする。
7. required Audit Eventとhigh-risk local mutationがatomicである。
8. log / metric / alert / audit outputがredaction / cardinality / sampling契約を守る。
9. User Flow / Page / API / DB / Provider / Recoveryの各layerが互いの責務を取り違えない。

**TST-GEN-002:** Test passは単なるHTTP 2xx、snapshot一致、line coverage達成だけで判定せず、当該Test CaseのDomain / DB / Provider / Audit postconditionを明示assertする。

---

## 7. Test level classification

| Level | Purpose | SUT | Real component | Fake / Stub | DB | Browser | External Provider | Failure injection | Required assertion | Trace target |
|---|---|---|---|---|---|---|---|---|---|---|
| Unit | pure decision / schema / formatter / classifier | 1 module / pure service | production code | dependency portのみ | No | No | No | function-level | exact return/error + no secret output | `BR-*`, `AR-*`, schema rule, `SEC-*`, `REL-*`, `OBS-*` |
| Integration | application service + repository + DB semantics | service/repository boundary | Hono service code, Drizzle/pg, real PostgreSQL | Provider adapter | Yes | No | No | DB/provider adapter hooks | rows, states, constraints, transaction result | `DI-030-*`, `DB-*`, `PAY-*`, `TQR-*`, `KRK-*`, `EML-*` |
| API | HTTP / Hono RPC contract | Hono route/middleware/service | Hono, Zod, auth middleware contract, real DB where mutation | Auth/Provider simulator | Usually Yes | No | No | transport + provider + DB | method/status/envelope/auth/idempotency/postcondition | `API-*`, `AR-*`, `SEC-*`, domain rule |
| Database | PostgreSQL physical invariant | migration/schema/SQL transaction | real PostgreSQL with required extensions | none | Yes | No | No | SQLSTATE/lock/fault | constraint name, winner/loser, rollback, history | `DB-*`, `DI-030-*`, `INV-*` |
| E2E | user-visible journey / role UX | Browser + React SPA + Hono + DB | production Web/API build + real DB | Provider/Auth controlled adapter as allowed | Yes | Yes | Normally No | network/API controlled faults | visible state + API/DB authoritative outcome | `UF-*`, `PG-*`, critical `INV-*` |
| Security | security control enforcement | Web/API/config/provider boundary | production security code | attacker inputs / signer fixture | As needed | As needed | No by default | invalid token/signature/config | deny/fail-closed/no side effect/redaction | `SEC-*`, `AR-*` |
| Reliability / Recovery | retry/unknown/reconcile/stuck | service/worker/reconciliation | production worker/service + real DB | deterministic provider simulator | Yes | Optional | No | named Fault Point | same Cause/key, schedule, convergence/review | `REL-*`, `PAY-*`, `EML-*`, `OBS-REC-*` |
| Provider Contract Smoke | adapter assumptions against provider test environment | provider adapter only | production adapter | none | isolated nonprod support DB if required | No | Stripe/ZeptoMail/Neon Auth test only | limited safe inputs | documented contract surface only | provider boundary rules |

**TST-GEN-003:** 同一Invariantを複数levelでTestしてよいが、最も低い再現可能なlevelに根本保証Testを置く。E2Eはcross-layer wiringを確認する補助保証とする。

**TST-GEN-004:** PostgreSQL constraint / lock / isolation / SQLSTATEをUnit mockで代替しない。

**TST-GEN-005:** Provider内部挙動をfakeの実装詳細として保証対象にしない。本システムが依存するrequest/response/correlation/failure modeだけをTest Double contractとする。

---

## 8. Canonical test source layout

RepositoryのTest source layoutは次を標準とする。

```text
src/
  ... production source ...

tests/
  unit/
  integration/
  api/
  db/
    migrations/
    constraints/
    transactions/
    concurrency/
  e2e/
  security/
  reliability/
  recovery/
  observability/
  provider-contract/
  fixtures/
    builders/
    webhook/
    provider/
    expected/
  harness/
    clock/
    random/
    fault/
    postgres/
    redis/
    auth/
    stripe/
    zeptomail/
    browser/
  traceability/
    test-manifest.json
```

Production source配下へTest-only HTTP endpointを置いてはならない。

**TST-GEN-006:** Fault injector、fake provider server、test clock admin control等はTest processからのみ到達可能なdependency injection / harnessとして実装し、Production route tableへ登録しない。

---

## 9. Test Case contract

各Test Caseはmachine-readable manifestまたはtest metadataとして最低限次を持つ。

```text
test_case_id
level
suite
upstream_rule_ids[]
system_invariant_ids[]
api_operation_ids[]
db_constraint_names[]
preconditions
fixture_ids[]
clock_instant
concurrency_seed|null
fault_points[]
expected_http|null
expected_domain_postconditions[]
expected_db_postconditions[]
expected_provider_postconditions[]
expected_observability[]
sensitivity_class
critical:boolean
```

**TST-TRC-001:** Test Caseは最低1つの上流Rule IDまたは本書Test Rule IDへ追跡できなければならない。

**TST-TRC-002:** Critical Testは対応するSystem Invariant / Security / Reliability / Audit ruleをmanifestへ明示する。

---

# Part II — Test Data / Determinism

## 10. Test data general policy

**TST-DAT-001:** Production DB dump、Production Provider export、Production Email list、Production QR、Production Session、Production logをfixtureに使用しない。

**TST-DAT-002:** Test dataは完全syntheticとし、PIIが必要な場合は `example.com`, `example.net`, `example.org` 等の予約用途domainを使用する。実人物名、実電話番号、実住所をfixtureへ必要なく含めない。

**TST-DAT-003:** Credential / API key / webhook secret / DB password / QR cryptographic keyの実値をrepositoryへcommitしない。通常Test用のsynthetic secretはruntimeに生成するか、明確なtest-only固定値をtest processのlocal scopeへ注入する。

## 11. Fixture naming / builders

Factory / fixture namingは次とする。

```text
build<Event|Profile|Order|Ticket|...>()       # persistence前のvalid object
insert<Event|Profile|Order|Ticket|...>()      # DBへcanonical row作成
fixture_<domain>_<state>_<purpose>             # reusable scenario
webhook_<provider>_<event>_<variant>           # raw signed webhook fixture
```

Builderはdefaultでvalid canonical objectを作り、invalid caseはoverrideで明示する。

Canonical fixture coverage:

- Event / Public Content
- Business Profile
- Role Assignment (`STAFF`, `ADMINISTRATOR`)
- Entry Ticket Offering / Sales Allocation
- Order / Order Item / Checkout Attempt / Payment Binding / Refund Record
- Entry Ticket / QR Token / Entry Check-in
- Karaoke Exclusive Scope / Slot / Hold / Reservation / Karaoke Ticket / Karaoke Check-in
- Goods / Inventory / Sales Allocation / Goods Order Item / Handoff
- Notification Request / Email Delivery Job / Delivery Attempt / webhook receipt
- Consistency Review Case
- Audit Event

**TST-DAT-004:** BuilderはInternal bigint IDを外部assertionのidentityへ使用しない。Browser/API assertionはPublic Referenceまたはcanonical business relationを用いる。

## 12. Public Reference / UUID

ProductionのPublic Reference生成は上流どおりCSPRNG-backed UUIDで維持する。

Testでは次のどちらかを使用する。

1. builderへ明示的なsynthetic UUIDを与える。
2. production generatorの出力をcaptureし、そのTest内で参照する。

UUID sequenceのglobal固定化でProduction random実装を置換してはならない。

**TST-DAT-005:** Test fixtureのPublic Referenceはcanonical lowercase UUIDとし、Internal IDと一致させない。

## 13. Clock / timezone

Canonical Test Clockはinjectable clock interfaceを使用する。

```text
clock.now(): Instant
clock.sleep_until(instant): awaitable  # production scheduler abstraction
TestClock.set(instant)
TestClock.advance(duration)
```

Default fixture instant:

```text
2027-01-15T03:00:00.000Z
= 2027-01-15T12:00:00+09:00 Asia/Tokyo
```

これは実Event開催日時を意味せず、Test用のsynthetic instantである。

**TST-DAT-006:** Time-dependent Testは実時間で30分、45分、1時間、22時間待機せずTest Clockをadvanceする。

**TST-DAT-007:** deadline / half-open intervalは `just-before`, `exact`, `just-after` の3点を最低限Testする。

**TST-DAT-008:** Karaoke日付 / bucket / check-in判定は`Asia/Tokyo` calendar boundaryを使用し、DB保存instantはUTCとしてassertする。

## 14. Money / quantity

- amountは最小通貨単位の整数 / API decimal stringでTestする。
- floating pointをexpected money計算に使用しない。
- `0`, `1`, boundary maximum practical fixture、quantity limit境界をTestする。
- Client supplied amount/currencyがauthorityにならないnegative caseを必須とする。

## 15. Random / QR

QR raw token generation、nonce、cryptographic keysはProduction contractを弱化しない。

**TST-DAT-009:** QR unit/integration Testではsecure-random portへtest implementationを注入して再現可能なbyte sequenceを返してよい。ただしproduction implementationがCSPRNGを利用するconfiguration testを別に持つ。

**TST-DAT-010:** raw QR token / raw QR payloadはfailed assertion message、snapshot、trace、screenshot、JUnit XML、CI annotationへ出力しない。QR assertion helperは`<redacted-qr>`を返す。

---

## 16. Database isolation

Database TestはNeon PostgreSQL互換の**実PostgreSQL engine**を使用し、`pgcrypto` と `btree_gist` を有効化する。

Exact PostgreSQL major versionは `SPEC-180` がdeployed Neon projectと一致するよう固定する。Test suiteはmajor mismatchを検出した場合にmigration/DB gating suiteをfailする。

Isolation strategy:

- Test run開始時にephemeral databaseを作る。
- migrationを0から適用する。
- workerごとに独立databaseを使用する。schema共有でparallel Testを分離しない。
- 1 Test内はtransaction rollbackを利用してよいが、COMMIT / concurrent transaction / advisory lock / migrationをTestするcaseは専用databaseで実commitする。
- cross-test row reuseを禁止する。

**TST-DB-001:** In-memory SQL implementation、SQLite、mock repositoryをPostgreSQL compatibility Testの代替にしない。

**TST-DB-002:** DB sessionは上流どおりUTC timezone、`READ COMMITTED`を明示確認する。例外は、§22 項目9でreadiness用の接続の `default_transaction_isolation` を `repeatable read` にするTestだけとする（その接続に限る）。

---

## 17. Provider Test Double contract

### 17.1 Stripe simulator

Stripe Test Doubleは少なくとも次を制御可能にする。

```text
checkout.create
checkout.retrieve
checkout.expire
checkout.expire rejected (session not open)
payment/checkout authority result
refund.create
refund.retrieve
idempotency same-key same-payload
idempotency same-key different-payload
429
5xx
definitive 4xx
latency
timeout before send
connection reset after request may have reached provider
provider accepted then local response lost
duplicate webhook
out-of-order webhook
invalid signature
stale/replayed timestamp
provider object lookup result
```

### 17.2 ZeptoMail simulator

```text
email.send (client_reference, request_id)
provider acceptance
same client_reference sent twice (no provider-side suppression assumed)
rate limit clearly not accepted
5xx
timeout/reset -> UNKNOWN_RESULT
provider accepted then response loss
unmapped error response -> UNKNOWN_RESULT
webhook Delivered / Soft bounce / Hard bounce / Feedback loop
webhook_request_id duplicate
multiple events in one request -> IGNORED (UNPAIRED), receipts per event_index
webhook arrives while Job CLAIMED (before Send Mail response is persisted)
mailagent_key mismatch
unmatched webhook (client_reference)
invalid signature
stale timestamp
previous Authentication Key
```

simulatorは `SPEC-120` §56 の公開資料の前提を写す。`OPEN-MAIL-1〜10` で確定していない挙動（error codeの対応、Delivered eventのpayload、署名入力の細部）は、確定した事実に合わせてsimulatorとTestを更新し、未確定の挙動を事実として固定しない。

### 17.3 Neon Auth simulator

```text
valid verified identity
email unverified
expired token
invalid signature / issuer / audience
identity missing
user lookup temporary failure
JWKS refresh success/failure
role/profile lookup independent DB failure
```

**TST-PRV-001:** SimulatorはProviderの内部queue、fraud engine、mail delivery network等を再現しない。

**TST-PRV-002:** Simulator responseはcaseごとに決定論的scriptで定義し、random failureを標準gating suiteへ導入しない。

---

## 18. Provider Contract Smoke

実Providerを利用するTestは標準Unit / Integration / API / E2Eから分離し、`provider-contract` suiteとする。

- Production credential禁止。
- Production data禁止。
- Stripe test mode / ZeptoMail test-safe recipient（非本番Agent） / dedicated nonproduction Neon Auth projectのみ。
- destructive testはdedicated test entityだけへ作用する。
- Provider SLA、rate、delivery時間をpass条件にしない。
- Provider UI browser automationを標準contract smokeにしない。
- Network outageでcontract smokeが失敗しても、Unit / Integration evidenceを成功へ書き換えない。
- Stripe webhook contract: test modeの自アカウントのEvent（本システムが購読するEvent type）のトップレベルの `account` が欠落またはnullであること（`SPEC-070` §8、`UCR-070-003` の前提）
- Stripe Checkout Session expire contract（`SPEC-150` `REL-PAY-016`、`UCR-150-010` の前提）: test modeで、`open` のSessionの失効が同じSessionを `status=expired`・`payment_status=unpaid` で返すこと、失効済みのSessionの失効（別のkey）が拒否され、その後のread-only lookupが `status=expired`・`payment_status=unpaid` を返すこと、同じkeyの失効の再送が最初の結果を返すこと

**TST-PRV-003:** Deployment gateでProvider Contract Smokeを必須にする環境と頻度は`SPEC-180`が決定するが、Production release前の最終staging検証では実行可能でなければならない。

### 18.1 Pages / Railway / Neon移行の必須契約検証

以下は本構成のCritical acceptance catalogであり、仕様書改定だけで実装・実行済みとみなさない。後続実装で各Caseを§9のmetadata / manifestへ登録し、通常のG2〜G9等の該当gateへ組み込む。mock / fixtureだけをNeon実Providerや実Browser互換性の証明にしない。

| Test Case ID | 必須検証 | Trace / Evidence |
|---|---|---|
| `TC-STACK-001` | Password、Google、OTP、Magic Linkの全方式で初回登録・Login・Email確認・Continuation・失敗 / 中断を確認。password resetも維持 | `FR-AUTH-001/004`, `AR-AUTH-006〜010`。非本番実Neon / ZeptoMail SMTP（Neon Auth用Agent）。Google認可画面は専用検証または管理された手動evidenceで確認し、標準mock E2Eで代替しない |
| `TC-STACK-002` | API用JWTとSession tokenを区別。署名、EdDSA、固定issuer / audience / JWKS、期限、未知key、境界900秒を検証 | `SEC-AUTH-001〜005/008`, `AR-SES-003〜005`。G4/G5 + 実Provider smoke |
| `TC-STACK-003` | LogoutでCookie / メモリーJWT / protected cacheを破棄。流出済みJWTは最大900秒残存し得るが、それ以降は拒否。残存中も現在Role / Ownership / Email確認を評価 | `AR-SES-008〜009`, `SEC-AUTH-012〜015`。決定論的Clockと実Provider Session終了を別々に確認 |
| `TC-STACK-004` | Directoryは3項目 / 1 Subject最大1行、現在Emailを返す。API / Email roleだけがviewを読め、元user / Session / password / account table、更新、他worker / Browserからの参照は不可 | `DB-ARC-008`, `EML-RCP-001〜004`, `SEC-DB-003〜005`。real PostgreSQL grant negative test + 実Neon schema適合 |
| `TC-STACK-005` | Railway認証中継のCookie、Origin / CORS / CSRF、OAuth callback、redirect、no-store、upstream allowlist。Safariで第三者Cookieを許可しない状態を含め、全4方式でSession / JWT取得が成立 | `AR-SES-003〜006`, `SEC-API-001〜008`, `INF-AUTH-001`。実Safari（または管理された実機手動evidence）を含む。WebKit engine単体を全Safari互換性の保証としない |
| `TC-STACK-006` | Google先行 / email先行双方で確認済みEmailの方式連携が同一Subjectを維持。未確認Email衝突で乗っ取り不可、別Subjectの履歴移管なし | `AR-AUTH-006`, `AR-ID-001〜004`。実Provider。Managed設定が任意に変更可能と仮定しない |
| `TC-STACK-007` | Magic Linkの300秒境界・再使用、OTP誤入力 / 期限 / attempt上限 / 再送、コードやlinkがlog / storageに出ないこと | `AR-AUTH-006〜008`, `SEC-AUTH-018`。期限 / 上限のProvider適用値をevidenceへ保存 |
| `TC-STACK-008` | 全詳細URLの直接アクセス / reload / Not Found、認可前の個人Data非表示、静的CSP / cache / headers、camera許可のdocument単位切替、公開artifactのSecret非混入 | `DEV-WEB-001〜008`, `SEC-WEB-003〜012`, `INF-VCL-004〜005`。SPA build / browser / artifact scan。旧Next.js mock buildを根拠にしない |
| `TC-STACK-009` | Access保護previewで本番API / Authを遮断した成果物検査、同一output hashの再upload、別production deployment ID、公開後smoke、旧productionへのrollback | `INF-DEP-001〜003`, `INF-RBK-001`。通信遮断失敗・意図せぬ接続attemptも検査failure。preview検査は本番連携の証明ではない |
| `TC-STACK-010` | Environment別Neon project（`test` は `SPEC-180` §8.1に従い、Provider contractが要求する場合だけ置き、置かない間はCIのephemeral PostgreSQL 17）/ Singapore / PG17、非本番への本番Auth clone禁止、R2に認証情報なし、Neon内の認証復旧とSession復活防止、復元後同一Subjectで所有権解決 | `INF-DB-001〜003`, `INF-BKP-001〜004`, `SEC-DB-011`。synthetic restoreと承認済みProduction-class quarantineの証拠を区別 |

全方式のproxy互換性 / Email連携 / Directory最小権限 / 復元安全性が未確認または不成立の場合、Production gateをblockedとする。テストskipやProvider動作を推測したmock期待値で解除しない。

---

## 19. Webhook fixture

Webhook Test fixtureはraw bytes + signed headers + parsed expected envelopeを保持する。

- Stripe fixture: test webhook secretで署名。
- ZeptoMail fixture: test Authentication Keyで、raw bytesにHMAC-SHA256を掛けた `producer-signature`（`ts` / `s` / `s-algorithm`）で署名する。MACの入力はraw bodyだけ（`ts` を含めない）、keyはtest Authentication Keyの文字列のUTF-8 byte列とする（`SPEC-120` §28。S-0で確認）。
- raw bodyをJSON parseして再serializeした値では署名検証しない。
- duplicate / reordered deliveryでは同じProvider event identifierを再利用する。
- timestampはTest Clockへ連動させ、境界をTestする。Stripeは300秒toleranceの299秒 / 300秒 / 301秒、ZeptoMailは過去側の24時間（86,399秒 / 86,400秒 / 86,401秒）と未来側の300秒（299秒 / 300秒 / 301秒）である（`SPEC-140` `SEC-EML-013`）。
- ZeptoMailの再配信fixtureは、最初の配信と同じraw body・同じ `producer-signature`（同じ `ts`）・同じ `webhook_request_id` を、Test Clockで +10分・+30分・+70分に届ける（S-5で観測した間隔。`SPEC-120` `OPEN-MAIL-4`）。それより後の再配信を前提にしない。それより後に同じ再配信が届いた場合も、`ts` の許容（過去24時間）とdedupeで扱えることを確かめる。
- recorded production webhookをfixture化しない。

**TST-PRV-004:** Fixture fileへfull Email、raw QR、Production provider IDsを含めない。

---

# Part III — Fault Injection

## 20. Fault Point registry

Canonical Fault Pointを次とする。

```text
FP.DB.BEFORE_TRANSACTION
FP.DB.INSIDE_STATEMENT
FP.DB.BEFORE_COMMIT
FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK
FP.PROVIDER.BEFORE_REQUEST
FP.PROVIDER.AFTER_REQUEST_MAY_HAVE_REACHED
FP.PROVIDER.AFTER_SUCCESS_BEFORE_DB_PERSIST
FP.WEBHOOK.BEFORE_RECEIPT_COMMIT
FP.BUSINESS_CONFIRMATION.MID_TRANSACTION
FP.AUDIT.BEFORE_INSERT
FP.AUDIT.INSERT_FAILURE
FP.EMAIL.BEFORE_CLAIM
FP.EMAIL.AFTER_CLAIM
FP.EMAIL.DURING_PROVIDER_CALL
FP.RECONCILIATION.BEFORE_ITEM
FP.RECONCILIATION.AFTER_AUTHORITY_READ
FP.RECOVERY.BEFORE_MUTATION
FP.RECOVERY.AFTER_PROVIDER_CALL
FP.RATELIMIT.STORE_UNAVAILABLE
FP.RATELIMIT.STORE_TIMEOUT
FP.RATELIMIT.STORE_MEMORY_FULL
```

**TST-FLT-001:** Fault Pointは1回発火 / N回発火 / always failをTestから選択でき、発火回数をassert可能にする。

**TST-FLT-002:** Fault PointはProduction runtimeから設定変更できない。Production環境変数や公開HTTP endpointで任意failure injectionを有効化しない。

**TST-FLT-003:** Failure injection後は「失敗したこと」だけでなく、DB row、Provider call count、Business Cause、Provider idempotency key、Audit Event、Consistency Reviewのpostconditionをassertする。

---

# Part IV — Unit Test

## 21. Unit Test responsibility

Unit TestはDB / Browser / external networkを使わず、pure decisionとserialization/validationを高速に検証する。

必須対象:

- pure Domain decision / state transition predicate
- Zod request / response / fixture schema
- amount / currency calculation
- order item total calculation
- owner/capability decision helperのpure portion
- Karaoke 15分 + 5分、half-open interval計算
- Hold / Payment Deadline / Safety Buffer predicate
- QR format parserのnon-secret parsing portion
- Email render context validation
- Notification Business Cause generation
- failure classification
- retry eligibility
- retry backoff / full jitter cap calculation（random source固定）
- safe redaction / masking
- structured log schema
- Metric label allowlist / reason category mapping
- Alert evaluation function
- HMAC correlation fingerprint deterministic behavior

**TST-UNT-001:** Unit Testでconstraint / transaction / Provider acceptanceを「保証済み」としない。

**TST-UNT-004:** UIの状態対応（Order / Ticket / Reservation / Slot / Goods / Notification state → 利用者向け表示）、Cart保存、Continuation Intentの検証、金額・日時のformatなど、`SPEC-050` が定める表示規則を実装する純粋関数はUnit Testで検証する。このTest CaseのIDは、`TC-<test-rule-id-without-TST-prefix>-<3-digit-sequence>` の `<test-rule-id>` に代えて、対象の `SPEC-050` Page ID（例: `PG-CRT-001`）またはRule IDを使用してよい。

**TST-UNT-002:** HMAC correlation fingerprintは同一key/version/inputで同じ32文字lowercase hexとなり、domain separationが異なれば異なることをTestする。HMAC-SHA-256、先頭16 bytes truncationをknown vectorで検証する。

**TST-UNT-003:** Redaction TestはAuthorization/Cookie、access/refresh token、Stripe/ZeptoMail secret、DB connection string、raw QR、full Email、provider raw body、SQL bindをinputへ含めてもoutputへ出ないことを検証する。

---

# Part V — Database / Integration Test

## 22. Migration Test

Migration Testは空DBから全migrationを順番に適用し、次をassertする。

1. `app` schemaが存在する。
2. `pgcrypto`, `btree_gist` が使用可能。
3. expected table / column / type / default / nullabilityが存在。
4. named PK / FK / UNIQUE / partial UNIQUE / CHECK / EXCLUDE / indexが存在。
5. `app.audit_events` migrationがSPEC-160どおりappend-only access modelを構成する。
6. migrationを二重適用するのではなく、migration historyに従い1回だけ適用される。
7. migration失敗時にservice schema versionを成功扱いしない。
8. supported previous released schema fixtureからforward migrationしてhistorical rowを失わない。
9. 前のrelease相当のmigration setとrequired catalogを同梱したartifactのreadinessを、後続のmigrationの適用後に確認する（`SPEC-180` `INF-HLT-006`）。後続のmigrationが `INF-HLT-006` 4の許容範囲にある場合（required要素を変えずにtable・列・制約・index・sequenceを足す場合と、required制約を `VALIDATE CONSTRAINT` する（検証状態がfalseからtrueになる）場合）はReadyになる。次の場合はReadyにならない。後方互換な変更（既存CHECKの緩和など）を含むrequired要素の削除・属性の変更（CHECKの定義の変更、required列への `SET NOT NULL` を含む）、required tableへのNOT NULLでdefault・identity・generatedのない追加列、journalの先頭の不一致（hashの相違、同梱済みの行の欠落・間への挿入）、journalの不足、journalが同梱setと同じ長さのときの追加のobject。readinessの読み取りの間（catalogの読み取りの前後）にmigrationがCOMMITされた場合は、古いcatalogと新しいjournal（または新しいcatalogと古いjournal）の組み合わせで判定せず、COMMITされたmigrationが許容範囲の中ならReady、外ならReadyにならない。readinessの接続のsessionの `default_transaction_isolation` を `repeatable read` にした場合も、同じ結果になる（`SPEC-180` `INF-HLT-006` の読み取りの条件）。この場合のreadiness用の接続は、`TST-DB-002` の `READ COMMITTED` の明示確認の例外とし、migrationとfixtureの接続は `READ COMMITTED` を確認する。許容範囲のmigrationがDDLの後にCOMMITを遅らせる場合、lockの保持が `INF-HLT-006` のlock待ちの上限と読み直しの範囲に収まればReadyのままであり、超えればその検査はReadyにならず、COMMITの後の検査でReadyに戻る。

**TST-DB-003:** Down migrationをProduction rollback authorityとして要求しない。Deployment rollbackのschema compatibilityは`SPEC-180`が定義する。

**TST-DB-010:** 名称のCHECK（`SPEC-100` `DB-SAL-003`、`UCR-030-005`）を実PostgreSQLでTestする（G3）。(1) `app.entry_ticket_offerings`・`app.karaoke_sales_configurations`・`app.goods` の `name` と `app.order_items` の `item_name_snapshot` で、空文字、201 Unicode code pointsの値、`Cc`（C0、DEL、C1）を含む値、先頭または末尾にtrimで除かれる文字（U+0020、U+3000、U+00A0、U+FEFF、U+2028など）がある値、空白だけの値をCHECKが拒否し、200 Unicode code points（4 bytesの文字を含む）の値と、内部の空白（U+0020、U+3000）を含む値を受け付けること。(2) 違反する行（空白だけの `item_name_snapshot` を含む）を入れた前のschemaのDBへmigrationを適用すると、migrationが失敗し、その行が変更されず、制約が `NOT VALID` のまま残らないこと。

**TST-DB-011:** 金額の上限のCHECK（`SPEC-100` `DB-MNY-003`、`UCR-030-006`）を実PostgreSQLでTestする（G3）。(1) `app.entry_ticket_offerings`・`app.karaoke_sales_configurations`・`app.goods`・`app.order_items` の `unit_amount` と `app.orders` の `total_amount` で、99,999,999を受け付け、100,000,000をCHECKが拒否すること。`app.order_items` で、`unit_amount` が99,999,999以下でも `line_total_amount`（`unit_amount * quantity`）が99,999,999を超える行（例: 単価50,000,000、数量2）を拒否し、ちょうど99,999,999の行を受け付けること。単価99,999,999、数量2,147,483,647の行が、generated columnの計算のoverflow（`22003`）ではなく、CHECKの違反（`23514`）で拒否されること。(2) 違反する行を入れた前のschemaのDBへmigrationを適用すると、migrationが失敗し、その行が変更されず、制約が `NOT VALID` のまま残らないこと。

**TST-DB-012:** Eventの名称のCHECK（`SPEC-100` §13.1 `ck_events_name_single_line`、`UCR-030-008`）を実PostgreSQLでTestする（G3）。(1) `app.events` の `name` で、LF（U+000A）、CR（U+000D）、CRLFを、先頭・途中・末尾のいずれに含む値もCHECKが拒否し、改行を含まない名称（内部の空白を含む）を受け付けること。(2) 違反する行を入れた前のschemaのDBへmigrationを適用すると、migrationが失敗し、その行が変更されず、制約が `NOT VALID` のまま残らないこと。(3) 既存の `ck_events_name` の定義が変わらないこと。

### 22.1 Initial data seeding（`SPEC-100 §13.5`、`SPEC-180 §45.3`）

初期データの投入のTestは、実PostgreSQLで行う。fake storeやmockのDBで、transaction・advisory lock・CHECKを代替しない。Test Case IDとmanifestへの登録は、実装のWork Planが `SPEC-190` に従って行う。入力は合成値だけを使い（`DB-SEED-006`）、実在の会場名・日時・価格・個人情報を使わない。

**TST-SEED-001:** 作成をTestする（G3。(3) はG4）。(1) 空のDB（全対象が0件）で `CREATED` となり、Eventが1件、Offering・Goods・Exclusive Scopeが入力の件数だけ、Karaoke Sales Configurationが1件、Karaoke Slotが作ったScopeごとにwindowから決まる件数だけできること。(2) 作成した行の `business_timezone` が `Asia/Tokyo`、Offering・Goods・Karaoke Sales Configurationの `sale_control_state` が `SUSPENDED`、Offeringの `held_quantity` / `committed_quantity` が0、Goods 1件ごとにInventoryが1行あって `saleable_capacity` / `held_quantity` / `committed_quantity` が0、Karaoke Sales Configurationの `standard_usage_minutes` / `standard_maintenance_minutes` が15 / 5であること。Karaoke Slotの `state` が `AVAILABLE`、3時刻が `SPEC-090 §8.2` の標準algorithmどおり（windowの開始を丸めず、`window_end` を越える最終cycleを作らない）、`sales_configuration_id` が当該Eventの唯一のKaraoke Sales Configuration、`generation_cause_key` がこの実行の `operation_execution_id`、`generation_candidate_no` がScopeごとに `usage_start` の昇順に並べた0始まりの番号であること。`public_ref` がDB生成で、入力になかったnullableな項目が `NULL` のままであること（推測値を入れない。`DB-SEED-003`）。(3) 投入後に公開API（`API-PUB-001`、`API-PUB-005`、`API-PUB-006`、`API-PUB-008`、`API-PUB-010`）が作成した行を返し、購入可否の照会（`API-PUR-ELG-001`）が、作成したGoodsとKaraoke Slotについて購入できないと返し、reasonsに `SALES_STOPPED` を含むこと。(4) 入力が `sale_control_state`、counter（`saleable_capacity` を含む）、ID、`public_ref`、`business_timezone`、`standard_usage_minutes` / `standard_maintenance_minutes`、Karaoke Slotの `state`・3時刻・`generation_cause_key`・`generation_candidate_no` を含む場合に拒否されること。

**TST-SEED-002:** 冪等をTestする（G3 / G6）。(1) 2回目の実行が `NOOP` で、行数・値・`updated_at` が変わらないこと。(2) 運用で変更した値（Eventの `name`、Offeringの `unit_amount` や `sale_control_state`）が、再実行で巻き戻らないこと。(3) Eventが1件でOfferingが0件のとき、Offeringだけが作られること。Offering・Goods・Exclusive Scopeが1件以上あるとき、入力の件数が多くても足りない分を補わず、その対象を作らないこと。(3-1) 対象ごとに独立に判定すること。Event・Offeringが既にあり、Goods・Karaokeが0件のとき、Goods・Karaokeだけが作られ、Event・Offeringが `EXISTING` となること。Exclusive Scopeが既にあるとき、既存のScopeにSlotを作らないこと。(4) Eventが2件以上のとき、Karaoke Sales Configurationが当該Eventに2件以上あるとき、またはKaraoke Slotが0件のExclusive Scopeが当該Eventにあるとき（いずれも `karaoke` が `null` の場合を含む）、`FAILED` となり、行を作らず・更新せず、既存のScopeにSlotを補わないこと。(5) 同時にN個のコマンドを実行（barrier付き）しても、作成が1回分だけになること（`DB-SEED-002`）。(6) 保留: `goods` または `karaoke` が `null` のとき、0件のその対象の行もAudit Eventも作らず、その対象が `DEFERRED` となり、他の対象は通常どおり判定されること（作る行がなければ `NOOP`）。`karaoke` の `null` では、Karaoke Sales Configuration・Exclusive Scope・Slotのどれも作らないこと。後で値を入れて再実行すると、その対象が作られて `CREATED` となること。行がある対象に `null` を与えても行が削除されず、値を変えても行が更新されず、`EXISTING` となること。(7) 作成の候補があるとき、`event` または `entry_ticket_offerings` の `null`、top-level keyの欠落、未知のtop-level key、`karaoke` の中のkeyの欠落・未知のkeyで `FAILED` となること（候補がすべて保留の場合を含む）。(8) 対象ごとの状態（`CREATED` / `EXISTING` / `DEFERRED`）が出力され、入力の値が出ないこと（`INF-SEED-005`）。

**TST-SEED-003:** 失敗とrollbackをTestする（G3 / G6）。(1) 入力の検証の失敗（未知のkey、CHECKに反する値、Offering・Goods・Exclusive Scopeの1件だけが不正、Karaoke Slotのwindowの不正（`window_start >= window_end`、候補を1件も作らないwindow、異なるwindowの候補のOccupancy Intervalの重なり、作るSlotの総数が1,000件を超える））で `FAILED` となり、どの対象の行も残らないこと。接するwindow（前の候補の `cycle_end` が次の候補の `usage_start`）は受け付けること。販売設定の `currency` の検証（`DB-SEED-003`）は次をTestする。(a) 入力の販売設定の `currency` が1種類でない場合と、(b) 既存の販売設定が1件以上ある状態で、作成する販売設定の `currency` がその既存の販売設定と異なる場合（既存の販売設定の `currency` が既に2種類以上ある場合を含む）に、`FAILED` となること。このとき、作成の候補の行と投入のAudit Eventが残らず、既存の行はどの列も変わらずに残ること。既存の販売設定が0件の初回の投入では (b) を比べず、(a) を満たせば作成されること。販売設定の名称の検証（`DB-SEED-003`、`SPEC-030` `BR-SAL-010`、`UCR-030-005`）は次をTestする。検証はECMAScript `String.prototype.trim()` 相当で前後の空白を除いた後の値に対して行う。(i) Entry Ticket Offering、Goods、Karaoke Sales Configurationのいずれかの `name` が、trim後に空になる値（空白だけの値を含む）、trim後に201 Unicode code points以上になる値、trim後も `Cc`（C0、DEL、C1）が残る値（内部のタブ・改行と、前後にあってもtrimで除かれないU+0085などのC1を含む）、lone surrogateを含む値の場合に、`FAILED` となり、どの対象の行も残らないこと。(ii) trim後に200 Unicode code points（4 bytesの文字を含む）の名称は受け付けること。(iii) 前後に空白のある名称（`"\t商品\n"` のように、trimで除かれる前後のタブ・改行を含む）は受け付け、trim後の値（例では `"商品"`）が保存されること。EventとExclusive Scopeの `name` には本検証（`BR-SAL-010`）を行わないこと。Eventの名称の検証（`DB-SEED-003`、`SPEC-030` `BR-EVT-006`、`UCR-030-008`）は、入力の `event` の `name` がLF・CR・CRLFを含む場合に `FAILED` となり、どの対象の行も残らないこと、改行を含まない名称はtrimされずにそのまま保存されることをTestする。販売設定の `unit_amount` の金額の上限（`DB-SEED-003`、`SPEC-030` `BR-SAL-011`、`UCR-030-006`）は、Entry Ticket Offering、Goods、Karaoke Sales Configurationのいずれかの `unit_amount` が100,000,000の場合に `FAILED` となり、どの対象の行も残らないこと、99,999,999は受け付けることをTestする。(2) `FP.AUDIT.INSERT_FAILURE` でAudit Eventの挿入を失敗させ、投入全体がrollbackされて `FAILED` になること。(3) DB commitの応答喪失（Fault Point `FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK`）の場合は `TST-SEED-006` で行う。(4) `FAILED` のとき、コマンドが成功を示さず、deploymentを進めないこと（終了codeが非ゼロで、`UNKNOWN_RESULT` の終了codeと異なること。`CREATED` と `NOOP` は終了code 0で、結果の区分で区別できること。`INF-SEED-004`）。(5) 判定の順序: 作成の候補（行が0件の対象）がないときは入力を読まず・検証せず、入力が未設定または不正でも `NOOP` になること。作成の候補があるのに入力が未設定または不正なときは、候補がすべて保留の場合も含めて `FAILED` になり、行を作らないこと。lockを件数の判定より前に取得すること（`DB-SEED-002`、`INF-SEED-004`）。(6) コマンドのwindowの重なりの検証を外した場合（`tests/harness` のfault injection）に、排他制約 `ex_karaoke_slots_scope_occupancy` が最後の防御として働き、投入全体がrollbackされて `FAILED` になること。

**TST-SEED-004:** AuditをTestする（G3）。(1) 作成した行ごとに1件のAudit Eventが、投入と同じtransactionで記録されること。`audit_event_type=BUSINESS_EFFECT`、`actor_type=INFRASTRUCTURE_OPERATOR`、`operation_id=PROVISION.INITIAL_DATA_SEED`、`audit_result=COMMITTED`、`target_type` が `PUBLIC_CONTENT`（Event）、`ENTRY_TICKET_OFFERING`、`GOODS`、`KARAOKE_SALES_CONFIGURATION`、`KARAOKE_EXCLUSIVE_SCOPE`、`KARAOKE_SLOT` のいずれか、`target_ref` が作成した行の `public_ref` であること。`after_state` がOffering・Goods・Karaoke Sales Configurationで `SUSPENDED`、Karaoke Slotで `AVAILABLE` であること。Goods InventoryにはGoodsと別のAudit Eventがなく、GoodsのAudit Eventの `changed_fields` にInventoryの項目名が含まれること。(2) `NOOP` と、rollbackを確認できた `FAILED`、および `EXISTING`・`DEFERRED` の対象ではAudit Eventが増えないこと（`UNKNOWN_RESULT` は `TST-SEED-006`）。(3) `changed_fields` が項目名だけで、名称・日時・会場・価格・Karaoke Slotのwindow・入力の値がAudit Eventの全columnに含まれないこと（`OBS-AUD-014`）。

**TST-SEED-005:** 実値の混入と権限をTestする（G1 / G2 / G5）。(1) リポジトリの入力の見本が合成値だけ（予約済みdomain、架空の名称）で、secret scanを通ること。(2) コマンドのlog・標準出力・release evidenceに、入力の値とDB connection stringが含まれず、業務固有の項目は結果の区分・対象ごとの状態・`public_ref`・件数・実行identity・Audit Event IDだけであること。共通log項目（`timestamp`、`event_name`、`service=RECOVERY`、`environment`、`operation_id=PROVISION.INITIAL_DATA_SEED`、`operation_execution_id`、`result`、`failure_class`、`schema_version`）が出て、結果とlogの対応（`CREATED`→`SUCCESS`、`NOOP`→`NOOP`、`FAILED`→`FAILED`、`UNKNOWN_RESULT`→`PENDING` + `failure_class=UNKNOWN_RESULT`）が `INF-SEED-005` どおりであること。raw exception messageを含まないこと。(3) migration（`packages/db/migrations/`）に、`SPEC-100 §13.5` の対象（Event、Offering、Goods、Goods Inventory、Karaoke Sales Configuration、Exclusive Scope、Karaoke Slot）のINSERTが含まれないこと。(4) コマンドが対象の表と `app.audit_events` のINSERT、および判定に必要なSELECT以外のDML・DDL・GRANTを発行しないこと。runtime principal（`app_api_runtime` など）からは投入できないこと。(5) `SPEC-110` にEvent・Offering・Goods・Karaoke Sales Configuration・Exclusive Scopeの作成Operationがなく、Business APIにその経路が公開されていないこと。

**TST-SEED-006:** COMMITの結果不明をTestする（G3 / G6）。Fault Point `FP.DB.AFTER_COMMIT_SENT_BEFORE_ACK` でacknowledgementを失わせ、新しい接続での再照合（`DB-SEED-002`）を検証する。再照合がlockを取得してからSELECTし、作る予定だった行を基準にすること（既存のEventだけ、および `EXISTING`・`DEFERRED` の対象の行だけを成功の根拠にしないこと）を含める。(1) COMMITが成立していた場合: この実行のAudit Eventを確認して `CREATED`（終了code 0）となり、行とAudit Eventが1回分だけで重複しないこと。(2) 他の実行が作成済みで、この実行のAudit Eventがない場合: `NOOP`（終了code 0）となり、行を変更しないこと。(3) COMMITが成立していなかった場合: 作る予定だった行もAudit Eventもないことを確認し、retry budget内で同じ手順を再試行して `CREATED` となること。(3-1) Event既存でOfferingだけを作る実行のCOMMITが成立していなかった場合: Eventだけが存在していても `NOOP` とせず、Offeringが0件であることから未commitと判断して再試行し、Offeringが作られること。(3-3) Event・Offeringが既にあり、Goods・Karaokeだけを作る実行のCOMMITが成立していなかった場合: Event・Offeringが存在していても `NOOP` とせず、作る予定だった対象（Goods、Karaoke Sales Configuration、Exclusive Scope）が0件であることから未commitと判断して再試行し、それらとKaraoke Slotが作られること。(3-2) 元の接続がlockを保持してCOMMITを処理している間に再照合が始まる場合: 再照合のlock取得が待たされ、元のtransactionの終了後にcommit済みの行とAudit Eventを確認して `CREATED` となること（未commitと誤認しないこと）。(4) 再照合も接続障害・lock待ちの超過で失敗する場合: `UNKNOWN_RESULT` となり、`FAILED` の終了codeと異なる非ゼロの終了codeで終了し、deploymentが進まず、COMMIT済みの行とAudit Eventが削除・修復されずに残り、追加のAudit EventとConsistency Review Caseを作らず、`reliability.unknown_result.opened` と `result=PENDING`・`failure_class=UNKNOWN_RESULT` のlogが出ること。(5) (4) の後で接続を回復して同じコマンドを再実行すると、COMMIT済みなら `NOOP`、未commitなら `CREATED` となり、行が重複しないこと。

## 23. Constraint Test

最低限、次のphysical invariantを実PostgreSQLでTestする。

- PK duplicate rejection
- FK orphan rejection
- `public_ref` uniqueness
- state CHECK
- quantity / amount / counter CHECK
- active Role partial unique `ux_role_assignments_profile_role_active`
- active Checkout binding `ux_payment_bindings_order_active`
- live full Refund `ux_refund_records_order_live_full`
- active Entry/Karaoke QR token partial unique `ux_qr_tokens_entry_active`, `ux_qr_tokens_karaoke_active`
- Karaoke occupancy EXCLUDE `ex_karaoke_slots_scope_occupancy`
- active Karaoke Hold `ux_karaoke_holds_slot_active`
- source-to-entitlement unique relation / ticket issuance ordinal unique
- webhook event dedupe unique
- Notification business cause unique
- ZeptoMail `(provider_event_key, event_index)` unique
- Goods / Entry allocation uniqueness and safe counters

**TST-DB-004:** Constraint loserはconstraint名を取得してexpected `CONFLICT_LOSER` / duplicate / consistency classificationへmapできることをAPI/Integration Testと組み合わせて検証する。

## 24. Transaction / lock Test

実connectionを2本以上使用し、少なくとも次をTestする。

- `READ COMMITTED` visible-state semantics
- `SELECT ... FOR UPDATE` serializes same resource mutation
- role last-administrator advisory lock
- `FOR UPDATE SKIP LOCKED` Email claim
- transaction rollbackでcounter / Order / Ticket / Audit rowが残らない
- `40001` retry path
- `40P01` deadlock retry path
- 1秒`lock_timeout`（SQLSTATE `55P03`）のretry pathと、4 attempts / 最大経過5秒での枯渇時`503 DATABASE_TEMPORARY_FAILURE`
- `55P03`後は失敗したtransactionを明示的に`ROLLBACK`してから新しいtransactionで再実行し、失敗状態のtransactionを再利用しない
- `lock_timeout`が各ロック取得に適用されること（1 attempt内で複数のロックを順に待つと待機の合計が1秒を超えうる）と、最大経過時間5秒が最初のattempt開始からの累積で適用されること
- `FOR UPDATE SKIP LOCKED` claimが行ロック競合はskipし、テーブルロック待機で`lock_timeout`を超えた場合は`55P03`としてtransaction retry対象になること
- 5秒normal `statement_timeout` contractに対するapplication mapping
- 2秒pool acquisition timeout mapping
- COMMIT acknowledgement loss

`40001` / `40P01` / `55P03`を自然発生に任せず、transaction ordering / test hook（別connectionが保持するrow lockに対する1秒`lock_timeout`を含む）で再現する。

**TST-DB-005:** `23505`, `23P01`, `23514`, `23503`をblind retryするTest expectationを作らない。current stateとconstraint名で分類する。

**TST-DB-006:** historical rowのnormal hard delete APIが存在しないこと、repositoryがfinancial / entitlement / check-in / role / audit historyを通常削除しないことをTestする。

## 25. Audit DB atomicity

**TST-DB-007:** Role grant/revoke、QR rotation、Karaoke Reservation cancellation、Inventory adjustment、Goods Handoff、Entry/Karaoke Check-in、Public Content publish/archive、Notification cancel等のlocal high-risk mutationはBusiness effectとrequired Audit Eventを同一transactionでcommitする。

**TST-DB-008:** `FP.AUDIT.INSERT_FAILURE` でAudit insertを失敗させ、Business mutationがrollbackしsuccess responseが返らないことをTestする。

**TST-DB-009:** `app.audit_events` へのruntime principalのUPDATE / DELETEが拒否され、INSERTだけが許可されることをDB privilege Testで検証する。

---

# Part VI — API Test

## 26. API contract common matrix

`SPEC-110` / `SPEC-120` の現行API operationごとに、該当する項目をTestする。

- exact method / path
- path/query/body Zod validation
- JSON snake_case
- success envelope / common error envelope
- HTTP status
- safe error code
- unsupported methodの`405 METHOD_NOT_ALLOWED`（`Allow` header付き）、unsupported content typeの`415 UNSUPPORTED_MEDIA_TYPE`、未知pathの`404 RESOURCE_NOT_FOUND`（`SEC-API-022`、`SPEC-110` §21）
- `request_id` response header / error body一致
- Internal bigint ID非露出
- Public Reference wire format
- timestamp `Z` format
- money decimal string
- Authentication requirement
- email verified requirement
- Ownership / Capability
- role current re-evaluation
- Staff != Administrator
- transport `Idempotency-Key` contract
- error redaction
- response size / body limit where relevant
- Webhook raw-body boundary
- rate limit class（`SPEC-110` §56.1）と `429 RATE_LIMIT_EXCEEDED`（`Retry-After`付き）、store判定不能の `503 TEMPORARY_UNAVAILABLE`（`TST-RLM-*`）

**TST-API-001:** API TestはHono route tableをenumerateし、documented current routeとの差分を検出するcontract testを持つ。UCR-only routeはexpected catalogへ入れない。

**TST-API-002:** Protected routeはClient supplied `user_id`, `profile_id`, role, owner, price, payment resultをauthorityへ使用しない。

**TST-API-003:** owner-safe lookupは別UserのPublic Referenceを入力した場合に対象dataを返さず、上流error disclosure ruleを守る。

## 27. Current Operation coverage

Operation IDが明示されているcurrent operationsは100% API contract Test対象とする。少なくとも次のcatalogを含む。

```text
API-AUTH-001..004
API-PUB-001..011
API-PUR-ENTRY-001
API-PUR-CART-001
API-PUR-ELG-001
API-PUR-KRK-001
API-PUR-GDS-001
API-CHK-001
API-ORD-001..003
API-WHK-001
API-TKT-001..003
API-KRK-SELF-001..003
API-GDS-SELF-001..002
API-STF-CHK-001..002
API-STF-GDS-001..002
API-ADM-ORD-001..002
API-ADM-TKT-001..002
API-ADM-KRK-001..011
API-ADM-ENT-SALES-001..003
API-ADM-KRK-SALES-001..003
API-ADM-GDS-001..005
API-ADM-HOF-001..003
API-ADM-CNT-001..021
API-PUB-012
API-ADM-ROL-001..003
API-ADM-PAY-001
API-ADM-TQR-001
API-ADM-REC-001..007
API-WHK-EML-001
API-ADM-EML-001..005
```

全canonical routeは上記Operation ID manifestでTestする。method / pathの文字列fallbackは使用しない。

Release Manifestの `mounted_operation_ids`（`SPEC-180 §44`）に含まれるOperationは、上記のとおり100% contract caseを持つ。含まれないOperation（`SPEC-200` §7.5のUnmounted Operation）は、`ACC-GEN-029` の404 / 405 caseを1件以上持つ（`TST-COV-004`）。必須のOperation family Testの選択は `TST-COV-005` による。

## 27.1 Newly canonical operation family coverage

次のoperation familyは、それぞれの `SPEC-110` / `SPEC-120` / `SPEC-130` contractに対して、下表のTest assertionを必須とする。Unmounted Operationを前提とするassertionの扱いは `TST-COV-005` による。API / schema / behaviorの定義はSPEC-170では行わない。

| Family | Operation IDs | Required Test assertions |
|---|---|---|
| Entry sales management | `API-ADM-ENT-SALES-001..003` | `entry_sales.manage` allow / non-Administrator deny、Zod body strict（`held_quantity` / counter / Internal ID拒否）、capacity invariant `held + committed <= sales_capacity`、current-state conflict、Idempotency-Key / response loss、`409 STATE_CONFLICT` / `422 DOMAIN_RULE_VIOLATION`、Audit Event correlation |
| Karaoke sales management | `API-ADM-KRK-SALES-001..003` | `karaoke_sales.manage` allow / deny、`karaoke_slots.manage`で代替不可、standard 15+5 read-only、Slot state editor化不可、Zod body strict、conflict / Idempotency / Audit |
| Staff Goods Handoff | `API-STF-GDS-001..002` | `goods_handoff.execute` allow / deny、preview PII最小化（raw Email / Internal ID / raw QR / unrelated historyなし）、server current `PENDING` + `FULFILLABLE`、one-time completion、already `COMPLETED` replay、`VOID` / non-fulfillable conflict、response loss convergence |
| Admin Goods Handoff read | `API-ADM-HOF-001..002` | `goods_handoff.manage` allow / `goods_handoff.execute`との分離・no inheritance、PII最小化、current state読み取り、stale conflict reload、**Application Log / Metric / `operation_id` correlationをassertし、Audit Eventを要求しない**（readでありBusiness mutationではない） |
| Administrative Handoff Completion | `API-ADM-HOF-003` | `goods_handoff.manage` allow / `goods_handoff.execute`との分離・no inheritance、no generic state input / direct VOID / undo / reopen、before/after state、PII最小化、stale conflict reload、Idempotency-Key、**required Audit Event（before/after state / outcome / actor）と Application Log / Metric / correlation** |
| Authoritative admin read / filter | `API-ADM-KRK-008..011`, `API-ADM-GDS-002..003`, `API-ADM-CNT-001/003/004/009/010` | authorization後にのみ `DRAFT\|PUBLISHED\|ARCHIVED` / current counter / Slot・Scope current stateを返す、Zod query allowlist strict（unknown param拒否）、canonical sort tuple、cursor opaque、client-side全件filter不可、public API代用不可 |
| Recovery commands | `API-ADM-REC-003..007` | `recovery.exception.execute` allow / `recovery.review`だけではdeny、operation-specific precondition、same Business Cause / provider key、15秒deadline、result unknownをsuccessにしない、conflict / response lossでblind再送しない、post-verification、Audit Event（exact Operation ID）、secret / raw provider body / full Email非返却 |
| Content / Goods / Role / Slot / Scope manage | `API-ADM-CNT-002/005..008/011..016`, `API-ADM-GDS-001/004/005`, `API-ADM-ROL-001..003`, `API-ADM-KRK-003..006` | capability allow / deny、Zod allowlist / strict、current state conflict、Idempotency-Key / response loss、Publication State machine、Inventory counter invariant、Role active unique / last-administrator protection、Slot GiST overlap / no resale、Audit / observability |

各familyは上記に加えて共通API contract Test（auth、error envelope、`request_id`、Internal ID非公開、Owner-safe / capability disclosure）を通す。

## 27.2 Cart / Logo / Profile / Notification contract cases

以下はCanonical Owner本文へ反映された契約の必須Caseであり、記載だけでTest実装・実行・受入Evidenceが存在するとは扱わない。TC IDは本書のTest Ruleに結び付け、各Caseをmanifest／runtime result／Acceptanceへ接続する。

**TST-API-004:** 統一Cart APIと既存単品互換APIは同一業務Ruleを検証し、複合Orderの確保・確定・解放をreal PostgreSQLで検証する。

| Test Case ID | Canonical contract / assertions | Required groups | Acceptance |
|---|---|---|---|
| `TC-API-004-001` | `API-PUR-CART-001`, `FR-CRT-007〜008`, `BR-ORD-013〜014`, `DI-030-013`。Entry-only／Goods-only／混合の複数明細、Karaoke混入拒否、重複／件数／数量検証。1明細でも不成立ならOrder／全Allocation／counter更新が残らない。並行Cart同士・既存単品APIとの競合でも上限／在庫超過なし。response loss＋同一keyは同Orderへ収束、異内容keyは409 | G1/G3/G4/G10、互換導線G8 | ACC-BIZ-027 |
| `TC-API-004-002` | `PAY-CFM-012〜014`, `BR-ORD-015`, `DI-030-013`。検証済みPaymentから全Entry発行＋全Goods履行可能化＋全Allocation commit＋Order確定を一括成立。途中Faultで部分権利なし、同時／再送Webhookで重複発行なし。複合全明細の金額照合 | G3/G4/G6/G10 | ACC-BIZ-027 |
| `TC-API-004-003` | `BR-ORD-016`, `FR-CRT-010`, `DI-030-013`, `BR-GDS-006`, `REL-REC-018〜019`。取消／失効／支払不成立で全HELD Allocationとcounterを一括解放し、同じtransactionで `PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にする（Goods単独・複合。Handoffを作らない）。途中Faultで片側だけの解放なし。再実行で二重減算せず、確定済み資源を解放しない。counterが当該OrderのHELD数量に足りない場合はOrder・Allocation・counter・Itemを変えず、不足した対象の種類ごとにCaseを1件commitし（複合で両方不足なら2件）、同じincidentの再試行は同じCaseへ収束し（不足する対象が増えても既存Caseの `details` は作成時のまま）、resolve後の再発は新しいCaseになる | G3/G6/G10 | ACC-BIZ-027 |
| `TC-API-004-004` | `DB-ORD-004`, `DB-TQR-001`, `DB-TXN-005`。4値Purposeと排他的source FK、Goods明細へのEntry誤発行拒否、Allocation数量と明細一致、Order構成検証。複合full refundで使用済みEntryまたは完了Goodsがあれば通常開始不可 | G3/G4/G6 | ACC-BIZ-027 |

**TST-API-005:** `API-PUR-ELG-001` は本人向け参照だけであり、表示後の競合を購入時に再検証する。

| Test Case ID | Canonical contract / assertions | Required groups | Acceptance |
|---|---|---|---|
| `TC-API-005-001` | `FR-CRT-005,007`, `SEC-API-029`。Guest／未確認email拒否、既存Profileのみ使用、他者指定拒否、最大50件／重複／Karaoke数量検証。現在の容量・Account残数・全reason境界、非公開と不存在の秘匿、判定不能は503。業務DB・idempotency recordのwriteなし、Provider call／row lockなし。private/no-store、照会後の並行購入で最終判定が変わることと画面の再取得を検証 | G1/G3/G4/G5/G8 | ACC-BIZ-030 |

**TST-API-006:** Sponsor Logoは専用DB／公開・管理API／画面を通してPublication Stateと外部画像URLの安全性を維持する。

| Test Case ID | Canonical contract / assertions | Required groups | Acceptance |
|---|---|---|---|
| `TC-API-006-001` | `API-PUB-012`, `FR-PUB-015`, `BR-EVT-005`。PUBLISHEDだけ、sort同値の安定順、0件は空、取得Failureは503で他の公開情報に非波及。Footerの0件非表示／画像失敗時の名称代替／非公開漏洩なし | G3/G4/G5/G8 | ACC-BIZ-028 |
| `TC-API-006-002` | `API-ADM-CNT-017`, `API-ADM-CNT-018`, `FR-ADM-018`。現在ADMINISTRATOR＋public_content.manage、Staffのみ拒否、state filter／cursor／unknown query／不明ref／全管理Fieldのread | G3/G4/G5 | ACC-BIZ-028 |
| `TC-API-006-003` | `API-ADM-CNT-019`, `DB-SAL-002`。Logo表示名称のtrim、空欄拒否、1／200／201 Unicode code points、内部Cc拒否を検証（Profileの任意80文字とは別）。HTTPS画像URLでDRAFT作成、未知Field拒否、Idempotency replayで1row、Audit失敗でrollback | G1/G3/G4/G5 | ACC-BIZ-028 |
| `TC-API-006-004` | `API-ADM-CNT-020`。Field allowlist、長さ／順序境界、ARCHIVED編集拒否、expected_updated_at競合、同一key再送、未公開／公開row更新の反映と安全なAudit | G1/G3/G4/G5/G8 | ACC-BIZ-028 |
| `TC-API-006-005` | `API-ADM-CNT-021`, `ADM-CNT-004`。全許可／禁止Publication遷移、公開時の再検証、ARCHIVED→PUBLISHED直接拒否、hard deleteなし、Audit同一Transactionと競合後の再確認 | G3/G4/G5/G8 | ACC-BIZ-028 |
| `TC-API-006-006` | `SEC-WEB-026`, `SPEC-180`の画像origin設定。HTTPS／exact origin、userinfo／query／fragment／IP／unsafe scheme拒否、APIとCSP設定一致、no server fetch／upload、no-referrer、unsafe HTML拒否、URL全文をAuditへ記録しない | G1/G4/G5/G8、CSP設定検証 | ACC-BIZ-028 |

**TST-API-007:** 任意Display nameの保存・表示はBusiness Profile本人だけに限定し、Logo表示名称と混同しない。

`TC-API-007-001`: `API-AUTH-002/004`, `SPEC-030` §9.2。省略／null／trim後空文字／1・80・81 code points、絵文字・結合文字を含むUnicode長、内部Cc、lone surrogate（JSON escape `\uD800` 単独、`\uDC00` 単独、順序が逆の `\uDC00\uD800`、他の文字との混在）を含む値が `400 VALIDATION_FAILED` になり、既存の値が変わらずU+FFFDで保存されないこと（正しく対になったsurrogate pairは受理）、未知Field／Owner／Role入力、本人限定更新を検証する。既存rowはNULLで移行でき、未設定表示は「未設定」、登録・購入を妨げずNeon Auth氏名を複写しない。G1/G3/G4/G5/G8 → `ACC-BIZ-029`。

**TST-EML-002:** 複合確認は専用の1通知要求・1通へ収束する。

`TC-EML-002-001`: `ENTRY_GOODS_PURCHASE_CONFIRMED`, `EML-NTF-003`, `FR-EML-002,004`, `BR-ORD-015`。全Entry／Goods明細・合計・受取案内、片側欠落のrender拒否、未確定時生成なし、再送／補完の同一Business Cause、単独通知の重複生成なし、raw QR／不要PIIなし、Email失敗でも権利維持をProvider double＋real PostgreSQLで検証する。G1/G3/G6、Provider契約は非本番G9 → `ACC-BIZ-031`。

**TST-API-008:** Order通知サマリーは所有者向けDTOであり、通知Domain Stateを変更しない。

`TC-API-008-001`: `API-ORD-003`, `EML-NTF-003`, `SEC-API-029`。Purpose別対象通知、FAILED／PENDING／SENT／全CANCELED／要求欠落／複数時の優先順、SENT≠配送保証、サマリー部分取得失敗時のnull＋Order200、Order本体／認可失敗時の通常404／503、宛先・本文・Provider詳細非開示を検証する。G1/G3/G4/G5/G8 → `ACC-BIZ-032`。

**TST-API-009:** 公開読取（`SPEC-110` §26.1）は `PUBLISHED` の行だけをserver-sideの条件で返し、未設定値・件数・障害を推測や空成功に置き換えない。

`TC-API-009-001`: `API-PUB-001〜005`, `API-PUB-012`, `API-PUB-READ-001〜006`, `DB-SAL-001`, `BR-EVT-001〜002`, `FR-PUB-001〜007`。FAQ／Announcementの `DRAFT`・`ARCHIVED` が一覧・詳細に出ないこと、0件の空配列、順序と同値時の安定順、Eventの0件（`API-PUB-001`・`004` は404、一覧は空）と2件以上（行を選ばず500）、nullable列の `null` がそのまま返ること、Announcementの非公開と不存在が同じ404、UUIDでないref（`SPEC-110` §9 のcanonical UUIDでない値。nil UUID・max UUIDを含む）が照会前に `400 VALIDATION_FAILED` になること、未知queryの400、`excerpt` の空白正規化・100 code point境界と `excerpt_truncated`、Entryの販売状態の判定順と境界（開始時刻を含み終了時刻を含まない、`SUSPENDED`、購入Operation未登録時の `SALES_STOPPED`、容量0）、counter・残数・Internal IDを返さないこと、DB障害の `503 DATABASE_TEMPORARY_FAILURE` とschemaを満たさない行の `503 TEMPORARY_UNAVAILABLE`、Rate Limit class `public_read` をreal PostgreSQLで検証する。`API-PUB-012` についても、新たに適用する共通規則（Eventの0件で `items: []`、2件以上で500、未知queryの400、DB障害とschemaを満たさない行のcodeの区別）を同じ条件で検証する（Logo固有のcaseは `TC-API-006-001`）。G1/G3/G4/G5/G8 → `ACC-BIZ-010`、`ACC-BIZ-028`。

**TST-API-010:** Goodsの公開読取（`SPEC-110` §26.2）は当該EventのGoodsを全件返し、販売状態をserver-sideで導出し、counter・件数・障害を推測や空成功に置き換えない。

`TC-API-010-001`: `API-PUB-010〜011`, `API-PUB-GDS-001〜004`, `API-PUB-READ-001〜002`・`004`・`006`, `UCR-110-004`, `BR-SAL-003〜005`, `BR-GDS-001`, `FR-PUB-009〜010`, `FR-GDS-001〜002`。`ENABLED`・`SUSPENDED`・販売期間外・在庫0のGoodsが一覧と詳細に出ること、0件の空配列、順序（`created_at ASC, public_ref ASC`）と同値時の安定順、Eventの0件（一覧は空、詳細は404）と2件以上（行を選ばず500）、`description` の `null` がそのまま返り一覧でも短縮されないこと、存在しない `goods_ref` の404、大文字の `goods_ref` が同じGoodsを返すこと、canonical UUIDでない `goods_ref`（nil UUID・max UUIDを含む）が照会前に `400 VALIDATION_FAILED` になること、未知queryの400、販売状態の判定順と境界（開始時刻を含み終了時刻を含まない、`SUSPENDED`、購入Operation未登録時の `SALES_STOPPED`、在庫0の `SOLD_OUT`）、counter・残数・`sale_control_state`・Internal IDを返さないこと、Goods Inventory行の欠落とschemaを満たさない行の `503 TEMPORARY_UNAVAILABLE`、DB障害の `503 DATABASE_TEMPORARY_FAILURE`、Rate Limit class `public_read` をreal PostgreSQLで検証する。G1/G3/G4/G5/G8 → `ACC-BIZ-010`。

**TST-API-011:** Karaokeの公開読取（`SPEC-110` §26.3）は当該EventのSlotを `state` によらず返し、販売状態と1時間bucketをserver-sideで導出し、件数・障害を推測や空成功・空き0に置き換えない。

`TC-API-011-001`: `API-PUB-006〜009`, `API-PUB-KRK-001〜006`, `API-PUB-READ-001〜002`・`004`・`006`, `UCR-110-004`, `KRK-AVL-001〜005`, `KRK-TIM-003〜004`, `BR-SAL-003〜005`, `FR-PUB-008`, `FR-KRK-001〜007`。販売案内の形と販売状態の判定順・境界（開始時刻を含み終了時刻を含まない、`SUSPENDED`、購入Operation未登録時の `SALES_STOPPED`）、`sale_dates` が全 `state`・過去のSlotを含む業務日の重複のない昇順であること、Slotの販売状態の判定順（`HELD`・`SOLD`・Slotの `SALES_STOPPED`・購入Operation未登録・開始前・終了・`SUSPENDED`・`usage_end - 30分` の境界の `PAYMENT_WINDOW_TOO_SHORT`。期限を過ぎた `ACTIVE` のHoldを持つ `HELD` のSlotも `HELD` であること。購入Operationの登録を切り替えた構成でも確かめる）、業務日とhourを `usage_start` の `Asia/Tokyo` で1つだけに分類すること（UTCの日付・hourとずれる時刻と、`usage_end` が次のhour・翌日に入るSlotを含む）、bucketの `total_count`・`available_count` とSlotのないhourを返さないこと、Slot一覧の順序（`usage_start ASC, public_ref ASC`）、Slotのない業務日の `items: []`、形式の違う値・実在しない暦日の `{date}` が照会前に `400 VALIDATION_FAILED` になること、存在しない `slot_ref` の404、大文字の `slot_ref` が同じSlotを返すこと、canonical UUIDでない `slot_ref`（nil UUID・max UUIDを含む）が照会前に400になること、Eventの0件・Karaoke Sales Configurationの0件（`006`・`009` は404、`007`・`008` は空）と2件以上（4 Operationとも行を選ばず500。存在しない `slot_ref`、Slotのない業務日でも500）、未知queryの400、Slotの `state`・`cycle_end`・Exclusive Scope・Hold・Order・Reservation・Internal IDを返さないこと、DB障害の `503 DATABASE_TEMPORARY_FAILURE` とschemaを満たさない行の `503 TEMPORARY_UNAVAILABLE`（`available_count: 0` や空の一覧にならないこと）、判定・分類に使う値（販売設定の販売期間、Slotの `usage_start`・`usage_end`）が非有限の場合と、販売設定の `sale_control_state`・Slotの `state` が列挙にない場合（DBのCHECKを外した合成データで作る）に、その値を読むOperation（販売設定の値はSlotのない業務日・存在しない `slot_ref` を含めて4 Operationすべて、Slotの `usage_end`・`state` は当該Slotを読む `006`（`sale_dates`）と、当該Slotの業務日の `007`・`008`、当該Slotの `009`。`usage_start` が非有限のSlotと、`usage_start` の `Asia/Tokyo` の日付が年0001〜9999の範囲外のSlot（業務日を決められないSlot）は、`006` と、Slotのない業務日を含む任意の業務日の `007`・`008`、当該Slotの `009`）が、応答に含まれない値でも `503 TEMPORARY_UNAVAILABLE` になること、Rate Limit class `public_read` をreal PostgreSQLで検証する。G1/G3/G4/G5/G8 → `ACC-BIZ-010`、`ACC-BIZ-014`。

## 28. Transport Idempotency

最低限次を共通contractとする。

1. same Principal + Operation + normalized request + same key -> existing transport resultへ収束。
2. same key + different normalized request -> `409 IDEMPOTENCY_KEY_REUSED`。
3. different Transport keyでも同一Domain Business Causeならcritical duplicate effectを作らない。
4. `request_id`変更はDomain duplicate許可理由にならない。
5. idempotency persistence障害時もDB unique / Business Causeでcritical duplicateを防ぐ。

**TST-IDM-001:** Transport Idempotency、Domain Business Cause、Provider Idempotency、Webhook Event dedupe、Ticket consume-once、Goods Handoff one-time、Notification Business Cause、Consistency Review dedupeを別々のTest Caseとして持つ。

### 28.1 Replay record（`SPEC-110 §18.1`、`SPEC-100 §43.1`）

replay記録（`app.idempotency_records`）のTestは、実PostgreSQLで行う。fake storeやmockのDBで、一意制約・同一transaction・期限・並行を代替しない。Test Case IDとmanifestへの登録は、実装のWork Planが `SPEC-190` に従って行う。

**TST-IDM-004:** 記録の構造とdigestをTestする（(1)〜(3) はG2 / G3、(4) は純粋な関数のTestとしてG1でも実行できる）。(1) `(principal_profile_id, operation_id, key_digest)` のUNIQUE、`key_digest` / `request_digest` が32 byte、`result_ref_type` の未設定と `result_refs` の空配列が対応する（CHECK）、`expires_at` が `created_at` + 24時間であること（`ck_idempotency_records_expiry` が両者の関係を固定し、関係を満たさない値をINSERT / UPDATEできない。`app_api_runtime` のDB権限で時刻の列が守られることは期待値にしない。`SPEC-100 §43.1`）。(2) 表にraw `Idempotency-Key`、応答body、Checkout URL、Stripe Session ID、個人情報の列がなく、保存された行にもそれらが含まれないこと（`DB-IDM-001`）。(3) 同じkeyでもPrincipal・Operation IDが違えば別の記録になり、互いに `409` を起こさないこと。(4) request digestがJSONのkey順序・書式上の空白・既定値の有無に依らず、同じ内容なら同じ値になること。`Authorization`・Cookie・`Idempotency-Key`・`X-Request-Id` を含まないこと（`API-IDM-005`）。

**TST-IDM-005:** 判定と応答をTestする（G4）。同じPrincipal + Operation + request + keyの再送が、既存の結果へ収束し新しい業務effectを作らないこと。同じkeyで別内容が、Domain stateを変更せず `409 IDEMPOTENCY_KEY_REUSED` になること。replayのHTTP statusが各Operationの定義どおりであること（例: 新規 `201`、replay `200`）。応答が現在の状態から作り直され、保存されたbody・Checkout URLを返さないこと。replay時の結果が各Operationの既存のreplay規則（SPEC-110 §§29,30,46,48,48.5など。終端状態でのreplayを `200` の既存結果とするOperationを含む）に従い、記録の存在によって上書きされないこと。複数transactionにまたがるOperationで、同じkeyの再送が同じBusiness Causeの既存の回復手順を続け、新しいBusiness Causeを作らないこと。Check-inがHeaderを受けても記録を作らないこと。業務更新を伴わず成功したNOOP（既存の有効Checkoutの返却、既に `CANCELED` のOrderの `200` など）の後に、同じkeyを別の対象に使うと `409 IDEMPOTENCY_KEY_REUSED` になり、別のCheckoutを開始しないこと。Refund requestの記録から、元のRefund Record（`business_cause_key`）を一意に再特定でき、別Business Causeの返金状態を返さないこと。既存のexact-match Slotを再利用するSlot generationで、元の候補を後から時間・Scope編集で移した後も、同じkeyの再送が再利用分を含む元の結果集合を返し、新しいSlotを作らないこと（`API-IDM-003`、`API-IDM-006`、`API-IDM-007`）。

**TST-IDM-006:** 期限をTestする（G3 / G4）。固定clock（記録の `created_at` / `expires_at` はDBの `transaction_timestamp()` で決まるため、Testはその時刻を制御できるDB fixtureを使う）で、`expires_at` の直前は記録が有効、`expires_at` 以後は記録なしと同じに扱われ、同じkeyの再利用が新しい要求として行を更新すること（新しいrequest digestで `409` にならない）。期限切れの行を同時に再利用する要求で、負けた側の条件付きUPDATEが0行になっても、行を読み直して `API-IDM-006` の2または3で判定すること（`API-IDM-009`）。期限切れの行をBusiness APIがDELETEしないこと（`app_api_runtime` にDELETE権限がない。`DB-IDM-003`、`API-IDM-008`）。

**TST-IDM-007:** 同一transaction・失敗・並行をTestする（G3 / G4 / G6 / G10）。(1) DB障害、またはretry上限を使い切ったretryable errorによる記録のINSERTの失敗、および記録のINSERT後・commit前のFaultで、業務更新と記録がどちらも残らず、`503 DATABASE_TEMPORARY_FAILURE` になり新しいerror codeが現れないこと。一意制約の競合（`23505`）は `API-IDM-009` に従い、その他の制約違反は `SPEC-110 §50` に従うこと。(2) 業務更新のrollbackで記録も残らないこと。(3) 記録が、そのOperationで業務更新を最初にcommitするtransactionにだけ書かれ、外部呼出しの後のtransactionで重ねて書かれないこと。外部呼出しの前に業務commitを持つOperation（購入開始、Checkout開始）では、再送が同じAttemptの復旧へ進むこと。lookupを先に行う照合Operation（`API-ADM-REC-006` など）で結果が不明だった場合は記録が残らず、同じkeyの再試行で照合が進むこと。最初の業務commitの後に外部呼出し（Stripe）が失敗して `424 STRIPE_TEMPORARY_FAILURE` を返す購入開始・Checkout開始では、記録が残り、同じkeyの再送が元のOrder・Attemptへ収束し新しいOrderを作らないこと（`API-IDM-004`）。(4) 同じ一意キーのN並行（同じrequestと異なるrequestの両方）で、初回が1件だけ成立し、残りが既存結果への収束または `409` になり、「処理中」を示す新しいHTTP status・error codeが現れないこと。Business Profileの `FOR UPDATE` を取るOperationで、同じProfileへのbarrier付きN並行（異なるkeyを含む）を行い、`40P01` が0件であること（`DB-IDM-002`）。G10のbarrier付き並行Testは、pre-release staging gateで実行する（§67）。

**TST-IDM-008:** 記録が失われても重複しないことをTestする（G3 / G6、`TST-IDM-003` の具体化）。記録の行をFaultで消す・期限切れにする・作らない状態で、同一Domain Business Causeの再送（SPEC-110 §52でDomain側のcanonical keyを持つOperation: Entry Ticket発行、Refund、Goods Handoff、Checkout Attempt、Role Assignmentのactive uniqueなど）を別のkeyまたは同じkeyで行っても、Domain Business Cause / DB uniqueがcritical duplicateを防ぐこと。Domain側に同一Business Causeの一意性がないOperationの別keyの再送を、重複防止の期待値にしないこと。このとき「同じkeyの別内容は `409`」を期待値にしないこと（`API-IDM-010`）。

---

# Part VII — Authentication / Authorization Test

## 29. Authentication

必須Case:

- Guest -> protected deny
- verified Session -> allowed when other preconditions pass
- email unverified -> deny
- expired token -> deny
- invalid signature / issuer / audience -> deny
- Auth service unavailable / JWKS unavailable -> Fail Closed
- Logout / revoked Sessionからの新しいSession利用・JWT発行はdeny。発行済みJWTの最大900秒残存と期限後denyを別Caseで確認
- Business Profile missing / ambiguous -> no privilege inference
- current Role re-evaluation after grant/revoke

**TST-AUTH-001:** Authentication failure時にcached Browser UI roleやClient role claimでmutationを継続しない。

## 30. Authorization / role / ownership

- CustomerはOperational Roleではない。
- StaffはAdministrator capabilityを得ない。
- AdministratorはStaffを自動継承しない。
- owner mismatchはIDORとして拒否。
- Role Assignment create/revokeは`role_assignment.manage`とcurrent stateを再評価。
- last Administrator revokeはadvisory lock下で拒否。
- same Role create concurrencyは1 active assignmentへ収束。
- role revoke concurrencyでもactive Administrator countが0にならない。

**TST-AUTH-002:** AuthorizationをUI hidden stateだけでTest完了としない。Hono API直接requestでも拒否されることをassertする。

---

# Part VIII — Payment / Refund Test

## 31. Order / purchase start

Entry / Karaoke / Goodsそれぞれで次をTestする。

- Auth / verified Email / Profile
- server-side price / currency
- sale period / capacity / inventory / slot current state
- Allocation / Hold + Order `PREPARED` atomicity
- external Checkout前にOrderが存在
- failure rollback
- same Business Cause retry

**TST-PAY-001:** Client price / currencyを改ざんしてもStripe requestはOrder Item Snapshotから生成される。

## 32. Checkout / Payment Confirmation

- Checkout create success -> Payment Binding persistence -> `AWAITING_PAYMENT`
- Stripeへ送る `expires_at` が `provider_request_started_at`（秒未満切捨て）+ 30分 + 60秒であり、同じAttemptの同じkeyの再送で同じ値になる（`SPEC-070` §11、`UCR-070-001`）
- Payment Binding transactionで、`expires_at` が送った値と異なる、`created` + 30分が `expires_at` より後、Payment DeadlineがDBの現在時刻以前のいずれかなら、Active Checkoutとして返さず `AWAITING_PAYMENT` へ進めない。DBの現在時刻はlockの取得の後に読む: transactionの開始時にはPayment Deadlineの前でも、別transactionでOrderのrowをlockして待たせ、lockを得た時点でPayment Deadlineを過ぎていればbindしない（`SPEC-070` §11、`SPEC-110` §29 手順9）
- Payment Bindingのcommitの後、URLを返す直前に、手順9で読んだDBの時刻と単調時計の経過からPayment Deadlineを過ぎている場合（偽の単調時計で、時刻を読んだ後にPayment Deadlineを越える経過を与える。単調時計はDBの時刻を読むqueryの前に1回だけ読まれ、そのqueryの応答の遅延（偽のDB接続でqueryの応答を遅らせる）でPayment Deadlineを越えた場合も同じ結果になる）、URLを返さず `409 STATE_CONFLICT`（`details: null`）となり、Payment BindingとOrder `AWAITING_PAYMENT` はcommit済みのまま残る。同じkeyの再送も `409` でURLを返さない。既存のActive CheckoutのPayment DeadlineがDBの現在時刻以前のOrderへの `API-CHK-001` も、URLを返さず `409 STATE_CONFLICT` となり、Order・Payment Bindingを変えない。既存のActive Checkoutを使用可能と判定した後、偽の単調時計でURLを返すまでにPayment Deadlineを越える経過を与えた場合も、URLを返さず `409 STATE_CONFLICT` となる。マシンのサスペンドで単調時計が進まない場合は `SPEC-110` §29 手順12 の前提の外であり、試験の対象としない（`SPEC-070` §11、`SPEC-110` §29 手順3・12）
- 期限内の支払はStripe上のSessionの状態で判定する: Payment Deadlineの後に支払済みで完了したSession（`status=complete`、`payment_status=paid`）の支払は、Webhookの到着や照合が `expires_at` を越えていても期限内として扱い（card paymentでは支払の成功はSessionの完了までに起きる）、Hold / Allocationが保持されていれば通常確定する（`REVIEW_REQUIRED` にしない）。Sessionが支払済みで完了していない成功Payment（Sessionが `expired` など）は `PAY-CFM-009` に従う。同じ支払が両方に当たるcaseがない（`SPEC-070` `PAY-CHK-007`・`PAY-CFM-009`）
- Payment Deadlineの後でも、Sessionから今後支払が成立しないこと（失効済み、または失効の操作の確認）を確かめるまで、Orderを `EXPIRED` にせずAllocation / Holdを解放しない（`SPEC-070` `PAY-FLR-003`、`SPEC-150` `REL-PAY-008`）
- 同一Attemptの `FAILED` の後の新しいCheckout Attemptは、各明細の販売期間の境界（開始時刻を含み終了時刻を含まない）と販売制御だけで可否が決まり、capacity・在庫・Purchase Limitで当該Order自身の確保を数え込まない。不成立ならAttemptを作らずOrderは `PREPARED` のまま（`SPEC-070` `PAY-CHK-010`、`UCR-070-002`）
- 同じOrderの `API-CHK-001` の並行要求（同じkey・別のkey）: 最初の要求が起点を記録してStripeを呼んでいる間（起点から60秒以内の `PENDING`）に来た要求は、Providerを呼ばず、Attempt・Orderを変えず、新しいAttempt・keyを作らずに `424 STRIPE_TEMPORARY_FAILURE` を返す。同じAttemptのProvider callは1要求だけが行う。race windowはbarrier / lock hookで作る（`SPEC-110` §29 手順4、`SPEC-150` `REL-PAY-013`、`TST-CON-001`）
- `API-CHK-001` の分岐の応答（`SPEC-110` §29 の「手順4〜11の分岐の応答」、`UCR-110-023`）: 次をそれぞれ確かめる。(1)〜(5)、(6) の `500`・`409`、(9)・(10) はURLを返さず、(1)〜(6)・(9)・(10) は記録（§18.1）を新たに書かない（その要求が手順4で先に書いた記録は残る）。(1) Attemptがない、最新のAttemptが `FAILED`、起点が `NULL` の `PENDING` のOrderで、Allocation / Holdが有効でない場合と、`FAILED` の後の販売Rule再評価が成立しない場合は `409 STATE_CONFLICT`（`details: null`）で、Attemptを作らず、起点を記録せず、Providerを呼ばず、Orderは `PREPARED` のまま。同じくAllocation / Holdが有効でないOrderでも、起点が記録済みの `PENDING`（60秒以内のもの、60秒を過ぎたもの）と `UNKNOWN` のAttemptでは `409` にならず `424 STRIPE_TEMPORARY_FAILURE` で、60秒を過ぎた `PENDING` は `UNKNOWN` に変わる。(2) 偽のProviderがSessionを作らずに確定的に拒否した場合と、送る前の入力の検証で送れない場合は `500 INTERNAL_ERROR`（`retryable: false`、`details: null`）で、Attemptは `FAILED`、Orderは `PREPARED`。同じkeyの以前のcallの結果が不明（timeoutなど）な後の拒否は `FAILED` にせず、Attemptは `UNKNOWN`、応答は `424 STRIPE_TEMPORARY_FAILURE`。(3) `PENDING` のAttemptと、元の要求の停止中に購入の継続で `UNKNOWN` に変わったAttemptのtransaction Bで、金額・通貨・`expires_at`・`created`・Payment Deadline・Karaokeの時間条件・Orderの状態・Allocation / Holdのいずれかが不成立の場合は `424 STRIPE_TEMPORARY_FAILURE`（retryable）で、Payment Bindingを保存せず、Attemptは `UNKNOWN`、Orderは変わらない。金額・通貨の不一致では `CONSISTENCY_FAILURE` のlog（`SPEC-160` `OBS-PAY-003`）が出る。(4) transaction Bの失敗・commitの成否不明（偽のDB接続で作る）と、Attemptの結果を記録するtransactionの失敗は `503 DATABASE_TEMPORARY_FAILURE` で、Stripeの結果（確定的な拒否を含む）によらず同じ。Attemptは記録できた結果か `PENDING`（後続のtransactionで記録した場合は `UNKNOWN`）のまま残る。この要求のStripe呼出しの間に（hookで止めて）別の購入の継続が60秒を過ぎた `PENDING` を `UNKNOWN` に変えた後にtransaction Bが失敗する場合は、Attemptは `UNKNOWN` のまま残り、応答は同じ `503` となる。さらにその後、照合に当たる処理が同じSessionをbindして `SUCCEEDED` にした場合と、非作成 / 再利用不能を確定して `FAILED` にした場合のそれぞれで、元の要求のtransaction Bがlockの取得の前にDB障害で失敗しても、Attempt（とPayment Binding・Order）は解決済みの状態のまま変わらず、応答は同じ `503` となる。transaction Bが実際にはcommit済みなら、Attemptは `SUCCEEDED` のままで、後続の記録で変わらない。transaction Bがcommit済みで成否不明の場合、同じkeyの再送は手順3に収束する。(5) Stripeが返したSession IDが別のOrderのPayment Bindingにある場合は、transaction Bの読取りで見つける場合と、読取りの後に別のtransactionが同じSession IDを保存して一意制約に当たる場合（barrier / lock hookで作る）の両方で `500 INTERNAL_ERROR`（`retryable: false`）となり、Payment Bindingを保存せず、Orderは変わらず、`CONSISTENCY_FAILURE` のlogが出る。Attemptは、読取りの場合は `UNKNOWN`、一意制約の場合は後続のtransactionで記録しなければ `PENDING`。一意制約の場合で、この要求のStripe呼出しの間に（hookで止めて）別の購入の継続が60秒を過ぎた `PENDING` を `UNKNOWN` に変えていたときは、rollbackの後も `UNKNOWN` のまま残る。(6) 元の要求のtransaction Bをhookで止めている間に、同じSessionで同じAttemptをbindした（照合に当たる）後に再開すると、手順12の確認の後に `200`（`reused: true`、手順6で得た `url`）を返し、何も書かない。Payment Deadlineを過ぎていれば `409 STATE_CONFLICT`。この要求のAttemptが `SUCCEEDED`・`FAILED` でそのPayment Bindingがない場合、BindingのSession IDが違う場合、Bindingがあり `AWAITING_PAYMENT` でない場合は、Attempt・Order・Payment Bindingを変えずに `500 INTERNAL_ERROR`（`retryable: false`）で、`CONSISTENCY_FAILURE` のlogが出る。(7) 最新のAttemptが `FAILED` のOrderへの同じkey・同じrequest digestのreplayは、`PAY-CHK-010` が成立すれば新しいAttemptを作ってStripeを呼び、記録を重ねて作らない。購入開始（`SPEC-110` §28）の同じkey・同じrequest digestのreplayで、既存のOrderの最新のAttemptが `FAILED` の場合も同じで、Order・Allocation・Holdを新しく作らず、`PAY-CHK-010` が成立しなければ (1) と同じ `409 STATE_CONFLICT` となる。(8) 既存のActive Checkoutの再利用は、偽のProviderのread-onlyの取得（1回だけ呼ばれ、自動再試行しない）が返した `url` を返す。取得したSessionの `status` が `open` でない、または `url` がない場合は `409 STATE_CONFLICT`、取得の一時失敗は `424`、確定的な失敗は `500`（`retryable: false`）で、いずれもURLを返さず、NOOPの記録を書かず、Order・Payment Bindingを変えない。取得の遅延（偽のProviderで応答を遅らせる）でPayment Deadlineを越えた場合は `409` となり、URLを返さないが、NOOPの記録は残り、同じkeyの再送も `409` となる。(9)（本文の分岐7）元の要求のStripe呼出しの後、結果の記録の前をhookで止め、その間に購入の継続で60秒を過ぎた `PENDING` を `UNKNOWN` に変える場合、照合に当たる処理で同じSessionをbindして `SUCCEEDED` にする場合、照合に当たる処理で非作成 / 再利用不能を確定して `FAILED` にする場合（`SPEC-150` `REL-PAY-014`）のそれぞれで、次を分けて確かめる。(a) `UNKNOWN` に変えた後に、再開した元の要求が `FAILED`（確定的な拒否）を記録しようとしても、Attemptは `UNKNOWN` のままで、Order・Payment Bindingは変わらず、応答は `424 STRIPE_TEMPORARY_FAILURE` となる。(b) `UNKNOWN` に変えた後に、元の要求が `UNKNOWN` を記録する場合は記録が許され、Attemptは `UNKNOWN` のまま（error codeと `updated_at` は更新されうる）で、Order・Payment Bindingは変わらず、応答は `424` となる。(c) `SUCCEEDED` または `FAILED` にした後に、元の要求が `FAILED` または `UNKNOWN` を記録しようとしても、Attempt・Order・Payment Bindingは変わらず、応答は `424` となる。`UNKNOWN` のAttemptが `FAILED` にならないので、続く購入の継続は新しいAttemptを作らない。同じkeyの再送は、`SUCCEEDED` なら手順3、`UNKNOWN` なら `424`、照合が確定した `FAILED` なら `PAY-CHK-010` に従う手順4に収束する。(10)（本文の分岐8）Orderが `PREPARED` で、最新のAttemptが `SUCCEEDED` で、そのPayment BindingがないOrder（テストのdataで作る）への `API-CHK-001` は、Providerを呼ばず、Attempt・Order・Payment Bindingを変えずに `500 INTERNAL_ERROR`（`retryable: false`）となり、`CONSISTENCY_FAILURE` のlogが出る（`SPEC-110` §29 手順3・12、`TST-CON-001`）
- `API-ORD-002` の支払可能性の終了（`SPEC-150` `REL-PAY-016`、`UCR-150-010`）: Provider doubleで次をそれぞれ確かめる。(a) 最初のlookupが `complete`・`paid` なら失効を呼ばず成功Paymentあり（`409 STATE_CONFLICT`）、`expired`・`unpaid` なら失効を呼ばず終了を確認（`200`）。(b) `open` なら失効を1回だけ呼び、失効の応答が同じSessionの `expired`・`unpaid` なら終了を確認し、追加のlookupをしない。(c) 失効の結果不明（timeout・応答の喪失・`5xx`・処理中の `409`）・一時失敗・拒否（`open` でないことによるものを含む）・認証の失敗・応答の形の不一致では、拒否の理由によらずlookupを1回行い、`expired`・`unpaid` なら終了を確認、`complete`・`paid` なら成功Paymentあり、`open`・lookupの失敗・`complete` で `paid` でない・`expired` で `unpaid` でない場合は未確定（`424`。資源を解放せず、失効を再び呼ばない）。(d) 最初のlookupの失敗と、`complete` で `paid` でない・`expired` で `unpaid` でない結果は、失効を呼ばず未確定。(e) 失効とlookupを自動retryせず、1回の処理のProviderの呼出しは最大3回。(f) 失効のStripe idempotency keyは、同じAttemptについて、初回とreplay（同じTransport key）と別のTransport keyの要求で同じ値（`checkout-expire:<Checkout Attemptの public_ref>`）。(g) 失効の各呼出しが `payment.checkout.provider_call` を1件出し、`failure_class` が `REL-PAY-016` の分類どおり（処理中の `409` は `UNKNOWN_RESULT`）で、Stripe idempotency keyをrawで出さず（`SPEC-160` §11）、応答のbodyを出さない（`OBS-PAY-002`、`OBS-PAY-010`）。(h) 終了の確認の後、解放のtransactionの前に `checkout.session.expired` のWebhookの処理がOrderを `EXPIRED` にした場合は `409 STATE_CONFLICT` で、Orderは `EXPIRED` のまま（`SPEC-110` §30）。(i) Sessionの作成のparamsに失効後の回復（`after_expiration.recovery`）を含めない（`SPEC-070` §11）。(j) 同じOrderへの並行の2要求（同じTransport keyと別のTransport keyのそれぞれ）: 両方が同じStripe idempotency keyで失効を呼び、Provider doubleが後の呼出しに処理中の `409` を返しても、後の要求は手順3のlookupで判定する。lookupが `expired`・`unpaid` を返す場合、失効の効果は1回だけで、解放は1回だけ行われ、両要求とも `200` になる（Orderのlockを先に取った側が解放し、もう一方は手順4で読み直した `CANCELED` の行。lockの取得順によらない）。lookupが `open` を返す場合、後の要求は未確定の `424` で、資源を解放しない。同じTransport keyの後の要求は `SPEC-110` §30 手順2の記録で直列化される。Test Case IDは実装のWork Planが §5 に従って割り当てる
- Payment Deadlineの前の `checkout.session.expired`（`SPEC-070` §20・`PAY-FLR-003`・`PAY-FLR-004`、`UCR-150-010`）: Payment Deadlineより前の固定clockで、`AWAITING_PAYMENT` のEntry・Goods・複合のOrderについて、失効したSession（明示cancelの失効によるもの、Stripe側の早い失効のそれぞれ）の `checkout.session.expired` を処理し、成功Paymentがなく失効を確認できる場合は、同じBusiness operation（1つのtransaction）でOrderが `EXPIRED`、`HELD` のAllocationが `RELEASED`、counterが解放分だけ減り、`PENDING_PAYMENT` のGoods Order Itemが `CANCELED` になる。その処理の途中（Orderの更新の後、解放の前など）にfaultを入れるとすべてrollbackし、Order・Allocation・counter・Goods Order Itemが変わらない。成功Paymentがある、または失効と未支払を確認できない場合は `EXPIRED` にせず、資源を解放しない。`AWAITING_PAYMENT` のKaraokeのOrder（`KARAOKE_PURCHASE`）についても、Payment Deadlineより前の固定clockで、Stripe側の早い失効によるSessionの `checkout.session.expired` を処理し、成功Paymentがなく失効を確認できる場合は、同じBusiness operation（1つのtransaction）でOrderが `EXPIRED`、`ACTIVE` のKaraoke Holdが `EXPIRED`、そのHoldの `HELD` のSlotが `AVAILABLE` になる（`SPEC-090` §11.2・`KRK-HLD-011`）。その処理の途中（Orderの更新の後、Holdの更新の後でSlotの更新の前など）にfaultを入れるとすべてrollbackし、Order・Hold・Slotが変わらない。成功Paymentがある、または失効と未支払を確認できない場合は `EXPIRED` にせず、Hold・Slotを解放しない（KaraokeのOrderの明示cancelは `SPEC-110` §30 が後続のUCRに回しているため、明示cancelの失効によるものは対象としない）。Test Case IDは実装のWork Planが §5 に従って割り当てる
- Browser returnだけでは`CONFIRMED`にしない
- duplicate success webhook
- 同じEvent IDの並行受信: 最初のrequestがReceiptを `RECEIVED` で作って処理している間（最後の更新から8秒以内）に来た同じEvent IDのrequestは、業務処理を呼ばず、Receiptを変えずに `503 TEMPORARY_UNAVAILABLE` を返す。`updated_at` が8秒より古い `RECEIVED` のReceiptに同じEvent IDのrequestが並行して来た場合は、条件付き更新に勝った1つだけが同じEvent / Business Causeとして処理を引き継ぎ、業務処理は1回だけ始まり、他は `503`。race windowはbarrier / lock hookと、`updated_at` を過去の値にしたReceiptで作る（`SPEC-110` §32 手順9、`SPEC-070` `PAY-WHK-008`・`PAY-IDM-003`、`TST-CON-001`）
- 引き継がれたrequestの遅れた確定: 最初のrequestがReceiptを作った後、その業務処理をhookで止める。期限内の応答と、期限後に残った処理の確定を分けて確かめる。(a) 期限内の応答: 最初のrequestは、hard deadline（8秒、`SPEC-150` §9）までに5xx（§32.2 の行）を返す。(b) 期限後に残った処理: 期限時のReceiptの更新をhookで失敗させてReceiptを `RECEIVED` のまま残し（処理していたprocessが期限の更新を終えられなかった場合）、Receiptの `updated_at` を書き換えずに実時間で8秒を超えて待ってから、同じEvent IDのrequestを送って引き継がせる。テストは、最初のrequestが得た後の `updated_at` を変えない（変えると、引き継ぎが `updated_at` を更新しない欠陥があっても残った処理の確定が0行になり、欠陥を検出できない）。引き継いだ後に、Receiptの `updated_at` が最初のrequestの得た値と異なることも確かめる。(1) 引き継いだrequestが `PROCESSED` で確定した後に、残った処理を再開して `FAILED_RETRYABLE` の保存と `PROCESSED` の確定をそれぞれ試みる。(2) 引き継いだrequestが確定する前に、残った処理が確定を試み、その後に引き継いだrequestが確定する。どちらも、残った処理の確定の条件付き更新は0行で、そのDomainの変更はROLLBACKされ、残った処理は応答を返さず（応答は(a)で終わっている）、Receiptは引き継いだrequestの結果になり、業務効果は1回だけである。(3) 期限時のReceiptの更新が成功して `FAILED_RETRYABLE` になった場合も、その後に残った処理を再開して確定を試みると、条件付き更新は0行で、Receiptは `FAILED_RETRYABLE` のまま変わらない（`SPEC-110` §32 手順16、`SPEC-150` §9、`SPEC-070` `PAY-WHK-008`・`PAY-IDM-003`、`TST-CON-001`）
- workerと再受信の確定の競合: `FAILED_RETRYABLE` のReceiptを内部retryまたは照合workerが読んで処理している間（hookで止める）に、同じEvent IDの再受信が再処理して `PROCESSED` で確定する。その後にworkerを再開して `FAILED_RETRYABLE` の保存と `PROCESSED` の確定をそれぞれ試み、workerの確定の条件付き更新は0行で、そのDomainの変更はROLLBACKされ、Receiptは `PROCESSED` のまま変わらず、workerのretryは予約されず、業務効果は1回だけであることを確かめる。逆の順（workerが先に確定し、その後に再受信が確定を試みる）では、再受信の確定は0行で `503 TEMPORARY_UNAVAILABLE` となり、Receiptはworkerの結果のまま変わらない（`SPEC-110` §32 手順16、`SPEC-150` `REL-WHK-004`、`SPEC-070` `PAY-IDM-003`、`TST-CON-001`）
- `REVIEW_REQUIRED` のReceiptがある同じEvent IDの再受信は、業務処理を呼ばず `200`（bodyは `{"data":{},"meta":{"request_id":…}}`）を返し、Receiptを変えない（`SPEC-110` §32 手順8）
- out-of-order webhook
- same Order confirmation concurrency
- Entitlement generation + Order `CONFIRMED` atomicity
- confirmation mid-transaction fault -> all rollback
- 確定の前提（`SPEC-150` `REL-PAY-017`、`REL-REC-021`、`UCR-150-011`）: Entryの確定について、fixtureで次をそれぞれ作り、確定しないことを確かめる。(a) OrderのPurposeが `ENTRY_TICKET_PURCHASE` でない（合成のGoods・複合のOrderをEntryの確定へ渡す）: `ORDER_PURPOSE_MISMATCH`、(b) Order Itemの小計の合計とOrder totalが違う: `ORDER_TOTAL_MISMATCH`、(c) Payment Bindingの `amount_total`・`currency` がOrderと違う: `BINDING_AMOUNT_MISMATCH`、(d) Itemに対応するAllocationがない・`HELD` でない・数量が違う: `ALLOCATION_NOT_HELD`、(e) Offeringの `held_quantity` が当該Orderの `HELD` 数量の合計より少ない: `OFFERING_COUNTER_INSUFFICIENT`、(f) Payment Bindingに別のPaymentIntent・ChargeのIDがある、または別のPayment Bindingが同じIDを持つ: `PAYMENT_REFERENCE_CONFLICT`。いずれも、Order `AWAITING_PAYMENT` は `REVIEW_REQUIRED` になり（`REVIEW_REQUIRED` のOrderは変わらず）、同じtransactionでreason `PAY_CONFIRMATION_INCONSISTENT`、`dedupe_key` `r150:PAY_CONFIRMATION_INCONSISTENT:order:<order_public_ref>:epoch-1`、対象FK `order_id`・`payment_binding_id`、`details` が `{"condition": ...}` だけのCaseが1件でき、Webhookから呼んだ場合はReceiptが `REVIEW_REQUIRED`（HTTP 200）になる。Allocation・counter・Entry Ticket・Notification Request・Payment Bindingの4列は変わらない。複数の条件が同時に成り立つ場合は `REL-PAY-017` の表の上の行の `condition` になる。同じincidentを、同じEventの再受信、同じSessionを指す別のEvent、照合、`API-ADM-REC-004` の経路で繰り返しても、Caseは1件のままで `details` は変わらず、Receiptの記録は一意制約の競合で失われない（並行の再試行はbarrier / lock hookで作る。`TST-CON-001`）。Caseは、Orderが `CONFIRMED` で §47 のPost verificationを満たす場合と、未支払側の終端のStateで確定の根拠のSessionが `status=expired`・`payment_status=unpaid` の場合にだけresolveでき（`UCR-150-012` で改めた基準）、終端のOrderで確定の根拠のSessionが `open` の場合はresolveできず、`CONFIRMED` でPost verificationを満たさない場合はresolveできない。resolvedの同じreason・同じOrderのCaseをfixtureで作った後の再発は `epoch-2` の新しいCase（`RECURRENCE`）になる（resolveの条件の `CONFIRMED`・終端のOrderは本規則の確認に入らないため、通常の遷移では作れない）。`API-ADM-REC-004` から呼んだ場合は、Caseと、Orderの `public_ref` を結果の参照とするTransport Idempotencyの記録が同じcommitで確定し、`409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`）が返る。同じkeyの再送は同じCaseへ収束して同じ `409` になり、fixtureで前提を直した後の同じkeyの再送は確定する。Payment Bindingの更新の一意制約（`23505`）の場合は、Order・Case・記録が残らず、`SPEC-160` `OBS-AUD-012` のimportant failureのAuditが残る。未支払が確定した場合（Sessionが `expired` 等）は、PaymentIntent・Chargeがなくても終端への遷移が成立する。§42 の照合から呼んだ場合は、そのitemが完了し他のitemが続く。Orderが `PREPARED` なら、Order・Allocation・counter・権利・Payment Bindingが変わらず、本規則のCaseもできない（Webhookの場合は次の項目の `ORDER_PREPARED` のReviewになる）。Payment Bindingの更新を一意制約（`23505`）で失敗させると（lock hookで別のBindingに同じIDを書く）、何も残らずCaseもできず、WebhookではReceiptが `FAILED_RETRYABLE`、再処理で `PAYMENT_REFERENCE_CONFLICT` になる。Receiptの条件付き更新が0行なら、Order・Caseを含めて何も残らない。Webhookの経路では、金額・通貨・correlationが正しく、transactionの前の検証（`SPEC-110` §32 手順14）を通るEventで (d)〜(f) を作り、transactionの前に止まらずこのCaseとReceipt `REVIEW_REQUIRED` に届くことを確かめる（`SPEC-070` `PAY-WHK-017`）。Test Case IDは実装のWork Planが §5 に従って割り当てる
- Webhookで確定しない分岐（`SPEC-150` `REL-PAY-018`・`REL-PAY-019`・`REL-WHK-010`・`REL-REC-021`・`REL-REC-022`、`UCR-150-012`）: Provider doubleとfixtureで次をそれぞれ確かめる。(a) Payment Bindingのない `checkout.session.completed`・`checkout.session.expired`: Stripeを呼ばず、Caseを作らず、Order・Bindingが変わらない。`completed` はReceiptが `REVIEW_REQUIRED`（HTTP 200）で `webhook.stripe.correlation_failed` が出る。`expired` はReceiptが `IGNORED`（HTTP 200）で `correlation_failed` が出ない。`expired` の受信の後に、§21.2 の照合が同じSessionをbindした場合（lookupが `open` を返した後に失効させるhook）、Orderは `AWAITING_PAYMENT` のまま残り、§42 のOrder `AWAITING_PAYMENT` の照合が `EXPIRED` にして解放する。同じEvent IDの再受信は業務処理をしない。(b) 取り直したSessionが `complete`・`paid` でない `completed`: 確定せず、Order・Caseが変わらず、Receiptが `FAILED_RETRYABLE`（HTTP 500）。(c) Bindingが非active、`mode` が `payment` でない、金額・通貨がOrderと違う、`client_reference_id`・`metadata.order_ref`・`metadata.checkout_attempt_ref` が違う・ない、の各 `completed`: 確定のtransactionを呼ばず（Allocation・counter・Ticket・Notification Request・Bindingの4列が変わらない）、Orderが `AWAITING_PAYMENT`・`PREPARED` なら `REVIEW_REQUIRED`、`REVIEW_REQUIRED`・`CONFIRMED`・終端なら変わらず、reason `PAY_CONFIRMATION_INCONSISTENT`、`dedupe_key` `r150:PAY_CONFIRMATION_INCONSISTENT:order:<order_public_ref>:epoch-1`、対象FK `order_id`・`payment_binding_id`、`details` `{"condition": ...}` のCaseが1件でき、Receiptが `REVIEW_REQUIRED`（200）。複数が同時に成り立つ場合は `REL-PAY-018` の表の上の行。金額・通貨の不一致では `OBS-PAY-003` のlogが出る。PaymentIntentが `succeeded` でない場合と同時でも表の `condition` になる。(d) `PREPARED` のOrderに有効なBindingがある（fixtureで作る）`completed`・`expired`: Orderが `REVIEW_REQUIRED`、`condition` `ORDER_PREPARED` のCase、Receipt `REVIEW_REQUIRED`。(e) 未支払側の終端のOrderへの `completed`（Sessionは `complete`・`paid`、PaymentIntent・Chargeは `succeeded`、表の `condition` なし）: Orderが変わらず、Bindingの4列が `NULL` のまま、reason `PAY_LATE_SUCCESS_RESOURCE_REUSED`、`dedupe_key` `r150:PAY_LATE_SUCCESS_RESOURCE_REUSED:order:<order_public_ref>:epoch-1`、対象FK `order_id`・`payment_binding_id`、`details` `{}` のCaseが1件でき、Receiptが `REVIEW_REQUIRED`（200）。`API-ADM-REC-007` はこのCaseを `409 CONSISTENCY_REVIEW_REQUIRED` でresolveしない。(f) `checkout.session.expired`: `AWAITING_PAYMENT` でlookupが `expired`・`unpaid` なら `EXPIRED` と解放とReceipt `PROCESSED`、counterが不足すれば（fixture）Order・Allocation・counterが変わらず `REL-REC-019` のCaseとReceipt `REVIEW_REQUIRED` が同じtransactionで残り、同じkeyのCaseが先にある場合（照合・`API-ORD-002` が先に記録）も既存Caseへ収束してReceipt `REVIEW_REQUIRED` が残る。lookupが `complete`・`paid` なら `condition` `EXPIRED_EVENT_SESSION_PAID` のCaseとOrder `REVIEW_REQUIRED`・Receipt `REVIEW_REQUIRED` で、その後の同じSessionの `completed` で確定する。lookupの失敗・`open` などは `FAILED_RETRYABLE` で資源を解放しない。`REVIEW_REQUIRED`・`CONFIRMED`・終端のOrderと非activeのBindingは、lookupをせず、Order・Caseが変わらずReceiptが `IGNORED`（200）。(g) 同じincidentを同じEventの再受信、同じSessionを指す別のEvent、`REL-PAY-017` のCaseのあるOrderで繰り返しても、Caseは1件のままで `details` は変わらない（並行の再試行はbarrier / lock hookで作る。`TST-CON-001`）。(h) Review記録のtransactionでReceiptの条件付き更新が0行なら、Order・Caseを含めて何も残らない。(i) `completed` で、確定のtransactionが `PREPARED` を読んで戻った後、Review記録のtransactionのlockの前にStateを変えると（hookで作る）、表の `condition` がなく、lockの後のStateが `AWAITING_PAYMENT`・`REVIEW_REQUIRED`・`CONFIRMED` なら何も記録せずReceiptが `FAILED_RETRYABLE`、終端なら `PAY_LATE_SUCCESS_RESOURCE_REUSED` のCaseになる。`expired` で、lockなしで `PREPARED` を読んだ後、lockの前にStateを変えると（hook）、lockの後のStateが `REVIEW_REQUIRED`・`CONFIRMED`・終端なら何も記録せずReceipt `IGNORED` になる（Caseを作らない）。lockなしで `PREPARED` を読んだ後、lockの前に `AWAITING_PAYMENT` にすると（lookupをしていないので）Receipt `FAILED_RETRYABLE` になる。lookupが `complete`・`paid` の後にlockの前で終端にした場合は `PAY_LATE_SUCCESS_RESOURCE_REUSED` のCaseとReceipt `REVIEW_REQUIRED`、`PREPARED` にした場合は `ORDER_PREPARED` のCase、`REVIEW_REQUIRED`・`CONFIRMED` にした場合は何も記録せずReceipt `IGNORED` になる。Review記録のtransactionのlockの前にBindingを非activeにすると（hook）、`completed` は `BINDING_NOT_ACTIVE` のCase、`expired` はReceipt `IGNORED` になる。`completed` で、表の確認の後、確定のtransactionの前にBindingを非activeにすると（hook）、確定のtransactionはOrderが `CONFIRMED` でも何も変えずに戻り、Receiptが `FAILED_RETRYABLE`、再処理で `BINDING_NOT_ACTIVE` のCaseになる。Orderを `CONFIRMED` にしたBinding以外（終端では全Binding）のPayment BindingのSessionが、支払が成功している、`open` である、`complete` で `paid` でない、または照会が失敗するOrderの `REL-REC-021` のCaseは、Orderが `CONFIRMED` で §47 を満たしても、未支払側の終端で確定の根拠のSessionが `expired`・`unpaid` でも、`API-ADM-REC-007` でresolveされない。それらのSessionがすべて `expired`・`unpaid` になった後はresolveされる。同じOrderに先に別の `condition`（例: `ALLOCATION_NOT_HELD`）のCaseがあって `BINDING_NOT_ACTIVE` が既存Caseへ収束した場合も、`API-ADM-REC-004` で `CONFIRMED` にした後にresolveされない。Test Case IDは実装のWork Planが §5 に従って割り当てる
- Refund Recordに対応しない `refund.created`・`refund.updated`・`refund.failed`（`SPEC-150` `REL-WHK-011`、`UCR-150-013`）: 3種のそれぞれで、Stripeを呼ばず、Order・Refund Record・Payment Binding・Allocation・権利・Caseが変わらず、Receiptが `REVIEW_REQUIRED`（HTTP 200）になり、`webhook.stripe.correlation_failed`（`error_code=REFUND_RECORD_UNRESOLVED`）が出る。EventのPaymentIntentが既存のPayment Bindingのものと同じでも結果は同じとする。同じEvent IDの再受信は業務処理をしない
- 成功Paymentとのcorrelationの記録（`SPEC-070` `PAY-CFM-015`、`SPEC-100` `DB-PAY-008`、`UCR-070-004`）: 確定と同じtransactionで、Payment Bindingの `stripe_payment_intent_id`・`stripe_charge_id`・`payment_completed_at`（Chargeの `created`）・`stripe_receipt_url`（Chargeの `receipt_url`。`null` なら `NULL`）が、Provider doubleが返した値になり、確定のtransactionがrollbackすれば4列も `NULL` のまま残る。`CONFIRMED` の後の再試行（同じEvent、別のEvent、照合）は4列を書き直さない。Sessionが `complete`・`paid` で、`SPEC-150` `REL-PAY-018` の表の `condition`（Payment Bindingの非active、Sessionの `mode`・金額・通貨・correlationの不一致）が成り立たないfixtureで、PaymentIntentがない、PaymentIntentかその `latest_charge` のChargeの `status` が `succeeded` でない場合は確定せず、Orderは変わらず、Receiptは `FAILED_RETRYABLE` になる（表の `condition` が同時に成り立つ場合は、前の項目のとおり表に従う。`SPEC-070` `PAY-CFM-015` の例外）。`API-ORD-003` の `receipt` は確定の直後から（`SEC-PAY-017` の照合を満たせば）URLを返す。Test Case IDは実装のWork Planが §5 に従って割り当てる
- replay後にexactly-once entitlement

**TST-PAY-002:** Payment AuthorityとOrder amount/currency mismatchはBusiness ConfirmationせずConsistency Failureへ分類する。

## 33. Refund

- full refund only
- required authorization / idempotency
- duplicate/live refund partial unique
- provider success
- definitive reject
- timeout / response loss -> `UNKNOWN_RESULT`
- same Provider idempotency key維持
- unknown後のblind second Refund禁止
- provider authority lookupでsafe resolution
- Domain cancellationとの責務分離

**TST-PAY-003:** Financial Refund successだけでTicket / Reservation / Goods stateを本書から推測変更しない。

---

# Part IX — Ticket / QR / Check-in Test

## 34. Ticket issuance

- `CONFIRMED`前にTicketを発行しない
- Entry quantity unitごと最大1Ticket
- Karaoke Reservationごと最大1Karaoke Ticket
- duplicate confirmationで追加Ticketなし
- cancellation / expiry state rule

## 35. QR

必須Case:

- canonical payload parse
- Entry/Karaoke purpose separation
- malformed
- unknown token
- wrong purpose
- revoked token
- unknown key version
- current + explicitly allowed previous key version
- crypto authentication failure
- key unavailable -> Fail Closed
- Owner-safe QR display
- used/canceled/expired Ticketへactive QR提供しない
- Entry QRの初回発行のparallel request -> Active Token 1件、全responseが同じpayload（`SPEC-150` `REL-TQR-001`）
- `VALID` でEntry Check-inがあるTicketへQRを返さず、発行せず、Caseを作らない（`SPEC-110` `API-TKT-003`）
- 発行のtransactionの間にTicketが終端になる、またはCheck-inがcommitされた場合に、発行をrollbackしてそのStateの応答を返す（`SPEC-110` `API-TKT-003`）
- Entry Ticketの復元できないTokenを読んだ後、復元できるTokenへのrotationが次の各時点でcommitされた場合に、Caseが残らず（lifecycle eventも出ず）、Ticketが `VALID` でCheck-inがないままならそのTokenのQRを、そうでなければそのStateの応答を返す（`SPEC-110` `API-TKT-003`、`SPEC-150` `REL-REC-023`）: (a) Caseのtransactionの最初の読み直しより前、(b) 最初の読み直しの後でCaseのINSERTより前、(c) rotationがTicket rowをlockしている間にCaseのINSERTが始まり、FKの検査がその `COMMIT` を待った場合。同じkeyのCaseが既にある状態で (b) が起きた場合も同じ応答とし、既存Caseを変えず、`DEDUPE` のeventを出さない
- 上の (b)・(c) で、別の復元できないTokenに替わった場合に、替わった後のTokenの `condition` のCaseが1件だけ残り、`409 CONSISTENCY_REVIEW_REQUIRED` を返す。同じkeyのCaseが既にあれば、それを変えずに同じ応答とする。やり直しの間に、復元できるTokenに替わればそのQRを返してCaseを残さず、さらに別の復元できないTokenに替わればCaseを残さず `503 DATABASE_TEMPORARY_FAILURE` とし、次の要求がそのときのTokenを記録する（`SPEC-110` `API-TKT-003`、`SPEC-150` `REL-REC-023`）
- Entry QRの初回発行の `COMMIT` の結果が不明な場合に、新しい接続で読み直した現在の値で判定する（`SPEC-110` `API-TKT-003`、`SPEC-150` `REL-DB-006`〜`008`）: `VALID` でCheck-inがなく復元できるTokenならそのQR、読み直しまでにTicketが `USED` 等の終端になった場合（Active Tokenが残る場合を含む）は `409 STATE_CONFLICT`、`VALID` のままCheck-inがある場合は `409 CONSISTENCY_REVIEW_REQUIRED`、対象でなくなった場合は `404`、復元できないTokenや許可していないkey versionのTokenへ替わった場合はそれぞれの応答、Tokenがない・読めない場合は `503`。どの場合も発行を同じ要求の中でやり直さない
- 初回発行の競合に負けた要求が、INSERTの待ちの後に読み直した現在の値で判定する（`SPEC-110` `API-TKT-003`、`SPEC-150` `REL-TQR-001`）: 勝者のTokenがcommitされ、Ticketが `USED` になっていれば `409 STATE_CONFLICT`、`VALID` のままCheck-inがあれば `409 CONSISTENCY_REVIEW_REQUIRED`、Tokenを復元できない場合と許可していないkey versionの場合はそれぞれの応答とし、どの場合もQRを返さない
- CaseのINSERTの後に始まったrotationは、Caseの `COMMIT` まで待つ（`SPEC-150` `REL-TQR-003`、`REL-REC-023`）
- Entry Ticketの、許可したkey versionのActive Tokenを復元できない -> 新しいTokenを発行せず、Caseが `SPEC-150` `REL-REC-023` のkeyで1件に収束。許可していないkey versionではCaseを作らずFail Closed
- rotationでold active revoke + new active 1件
- Admin responseへnew raw token非露出

**TST-TQR-001:** QR Test artifactにraw tokenを残さない。failure messageはToken fingerprintまたは`<redacted-qr>`だけを使用する。

## 36. Check-in

Entry / Karaoke両方で:

- Staff auth/capability
- `VALID -> USED` + immutable Check-in atomicity
- duplicate scan -> existing result
- concurrent scan winner 1 / loser convergence
- response loss -> rescanでexisting result
- canceled/expired/used rejection
- Karaoke time window just-before/exact/just-after
- DB failure -> no partial `USED` or Check-in
- consistency mismatch -> no second consume

---

# Part X — Karaoke Test

## 37. Slot time / generation

**TST-KRK-001:** Standard Slotは利用15分 + 整備5分、Occupancy `[usage_start, cycle_end)`を維持する。

Test:

- `usage_start < usage_end <= cycle_end`
- half-open boundaryで`A.cycle_end == B.usage_start`はoverlapしない
-同一Scope overlapはGiST exclusionで拒否
- different Scope same timeは許可
- Slot generation exact-match reuse
- batch内 / existing rowとのnon-identical overlap -> entire batch rollback
- `SALES_STOPPED` / `SOLD`もoverlap検査対象

## 38. Hold / Payment time

- Hold acquire -> 45分
- Checkout activation -> Payment Deadline 30分
- Holdに5分Safety Bufferが残る関係
- Stripeへ送る `expires_at` が `usage_end - 10分` を越えるCheckoutをActive化しない（Payment Deadlineは `usage_end` 以下でも。境界は `expires_at = usage_end - 10分` でActive化でき、1秒越えるとActive化しない。`SPEC-090` §12.3、`UCR-070-001`）
- Stripeの時計がDBより遅れている場合の時計のずれの検証: Stripeが返した `created` がPayment BindingのtransactionのDBの現在時刻 − 5分より前ならActive化しない（境界は − 5分ちょうどでActive化でき、1秒前ならActive化しない）。Provider doubleの `created` とDBの時刻を固定して、5分以内の遅れでは `expires_at <= usage_end - 10分` により、bindの時点のずれのままならStripeの時計での失効がDBの時計で `usage_end - 5分` 以前になることを確かめる。上限付近として、DBの時刻を読んだ時点の遅れを5分ちょうど（`created = bind_now - 5分`）、`expires_at = usage_end - 10分` とし、Provider doubleの時計でその後の遅れを4分59秒増やしても、Stripeの時計で `expires_at` に達する時刻がDBの時計で `usage_end` より前になることを確かめる。DBの時刻を読んだ後、bindのcommitまでに停止（commitの前の待機）を挟み、その間に遅れが増えても、増加の合計が4分59秒なら同じ結果になること（保証がbindの時刻によらないこと）も確かめる。Sessionの作成から失効までの遅れの増加が5分以上の場合は `SPEC-090` §12.3 の前提の外であり、試験の対象としない（`SPEC-090` §12.3、`SPEC-110` §29 手順9）
- DBの時計がStripeより進んでいる（Stripeの `created` が `provider_request_started_at` より数分前になる）などで、`payment_deadline_at <= hold_expires_at - 5分` と `expires_at <= usage_end - 10分` を満たしながら、送った `expires_at` が `hold_expires_at` を越えるCheckoutをActive化しない。境界は `expires_at = hold_expires_at` でActive化でき、1秒越えるとActive化しない（`SPEC-090` §12.3・§10.4、`SPEC-110` §29 手順9）
- concurrent Hold winner/loser
- exact expiry boundary
- expired Hold release
- Payment unknown中のpremature resale禁止
- late payment authority handling（Payment Deadlineの後に支払済みで完了したSessionの支払は期限内。Sessionの状態で判定し、Webhookの到着・照合の時刻を `expires_at` と比べない。`SPEC-090` §10.4・§14.4）
- Hold期限（`hold_expires_at`）の後に届いたWebhookでも、Sessionが支払済みで完了していれば期限内の支払であり、Hold / Slotが当該取引に保持されていれば通常確定する。DBの時計がStripeより進んでいて、DBの時刻で `hold_expires_at` を過ぎた後にStripeが受け付けて完了したSessionも同じく通常確定する（時刻を比べない）。Hold expiry finalizationは、DBの時刻で `hold_expires_at` に達しても、Stripeで当該Sessionから今後支払が成立しないことを確かめるまでHoldを `EXPIRED` にせず、Slotを解放・再販売しない（Sessionが `open` の間に実行して、Hold `ACTIVE`・Slot `HELD` のままであることを確かめる）。Sessionが支払済みで完了していない成功Payment（Sessionが `expired` など）と、Hold / Slotが既に保持されていない場合は、通常確定せず `REVIEW_REQUIRED` またはConsistency Reviewとする（`SPEC-090` §10.4・§23、`SPEC-070` `PAY-CFM-008`・`PAY-CFM-009`・`PAY-FLR-003`、`SPEC-150` `REL-PAY-008`）
- Reservation confirmation
- Reservation cancellation後Slot `SOLD`維持
- no resale
- Karaoke Ticket relation

**TST-KRK-002:** 取消後Slotを`AVAILABLE`へ戻すTest expectationを禁止する。

---

# Part XI — Goods Test

## 39. Allocation / Inventory

- sales allocation acquire
- current inventory counter
- capacity boundary
- concurrent purchase winner/loser
- allocation release on terminal unpaid outcome
- purchase confirmation commit
- invalid negative adjustment rejection
- held + committedを破壊するadjustment拒否
- aggregate mismatch -> Consistency Review

## 40. Handoff

- eligible Goods Item / Handoff precondition
- Staff authorization
- `PENDING -> COMPLETED`
- duplicate / parallel completion -> one effect
- response loss -> existing result
- `VOID` / non-fulfillable rejection
- Refund financial lifecycleとHandoff responsibilityを混同しない

**TST-GDS-001:** different Transport Idempotency Keyによるparallel Handoffでも1 completionへ収束する。

---

# Part XII — Notification / ZeptoMail Test

## 41. Notification generation

- deterministic Notification Business Cause
- duplicate source event -> 1 Notification Request
- missing Notification Request detection / repair
- source Business TransactionはEmail失敗でrollbackしない
- recipient authority = Profile -> Auth Subject -> Neon Auth
- recipient snapshot / revision
- render context Zod validation
- Email body非永続化

## 42. Email claim / worker

- `READY` queue eligibility（`UNKNOWN_RESULT` のJobはclaimされない）
- `UNKNOWN_RESULT` のJobのprobeは、Jobを `CLAIMED` にせずに `FOR UPDATE SKIP LOCKED` で取得し、一致した `UNMATCHED` のreceiptを適用して `SENT` / `CLOSED` へ進める（`SPEC-120` §30・§28.3）
- `FOR UPDATE ... SKIP LOCKED`
- `CLAIMED` lease 120秒
- parallel worker claim winner 1
- claim expiry before provider call -> safe READY recovery
- claim expiry after `provider_called_at` -> `UNKNOWN_RESULT`
- leaseの期限切れで別のworkerがclaimした後に元のworkerが復帰すると、元のworkerはmarkerを記録せずSend Mail APIを呼ばない。期限切れの後、別のworkerがclaimする前に復帰した場合も同じ。ZeptoMail simulatorへのSend Mailの呼出しはNotificationにつき1回（`SPEC-120` §31.2）
- no nested retry

## 43. ZeptoMail result

- acceptance（2xx + `request_id`）-> `SENT`
- rate limit clearly not accepted -> retryable/new Delivery Attempt per upstream
- 5xx / timeout / reset / 対応未確定の応答 -> `UNKNOWN_RESULT`
- `UNKNOWN_RESULT` でSend Mail APIを再度呼ばない（同じ・新しいProvider Correlation Key、新Attemptのいずれも。`EML-IDM-002`）
- provider acceptance after local response loss -> webhookで `SENT` へ収束
- webhookが届かないことを未送信として扱わない
- Email Logs API（Provider Result Lookup）を呼ばない（`SPEC-120` §28.3）
- 22時間で未解決 -> `BLOCKED` + `EML_PROVIDER_RESULT_UNRESOLVED`、再送なし
- 22時間の期限はprobeの回数によらない（Test Clock）: cadenceのprobeを使い切ったJob、次のcadenceの時刻が期限を超えるJob（jitterの上限・下限の両方）のどちらも、`next_attempt_at` が期限の時刻になり、その時刻のprobeで `BLOCKED` + Caseになる（`SPEC-120` §30）
- Business DBの復元後: Email Workerはclaimせず、`CLOSED` 以外のJobは `BLOCKED`（`PENDING` のNotificationは `FAILED_RETRYABLE`）+ `EML_PROVIDER_RESULT_UNRESOLVED` Case（同じ対象のunresolved Caseは増えない）になり、result `PREPARED` のAttemptは `provider_called_at` の有無によらず `UNKNOWN` になり（復元点で `CLAIMED` だったJobを含む。その後に一致したreceiptは `API-ADM-REC-006` で照合できる）、新しいAttemptは作られない。`API-ADM-EML-004` はresult `UNKNOWN` のAttemptが残るJobを `409` で拒否する。復元で `BLOCKED` にしたJob（手順3で補完したJobを含む）は `last_failure_class='RESTORE_UNVERIFIED'` になり、`API-ADM-EML-004` は `restore_unsent_confirmed` がない・`false` のとき `409 NOTIFICATION_NOT_RETRYABLE_NOW` でJobを変えず、`true` のときだけJobを `READY` にして印を `NULL` に戻す。`RESTORE_UNVERIFIED` でないJobの結果は、この欄によって変わらない。`API-ADM-EML-005` のcancelも、`RESTORE_UNVERIFIED` のJob（復元点でAttemptがなかったJobを含む）では `restore_unsent_confirmed` がない・`false` のとき `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` でNotification / Jobを変えず、`true` のときだけ `CANCELED` / `CLOSED` にし、`RESTORE_UNVERIFIED` は残る。source Reservationが `CANCELED` の `RESTORE_UNVERIFIED` の `KARAOKE_RESERVATION_CONFIRMED` は、suppressionで取り消されず、Job `BLOCKED`・Notification `FAILED_RETRYABLE`・Case unresolvedのまま残る（`SPEC-120` §32.1・§34.2）。復元したDBにNotification Requestが欠けたsource Business stateがあると、生成漏れrecoveryはJobを `READY` にせず `BLOCKED` + Caseとして補完し、Email Workerはそれを送らない（`SPEC-120` §25.2）
- `BLOCKED` の後に一致したverified webhook event（`UNMATCHED` の再照合を含む）は、自動ではAttempt / Notification / Jobを変えず、receiptを `IGNORED`（`email_delivery_attempt_id` あり）で保存する。lock取得後の再検証で、適用の直前に `BLOCKED` になったJobにも適用しない。22時間を過ぎて、期限の処理がまだ `BLOCKED` にしていない `UNKNOWN_RESULT` のJobに一致したeventも、適用せずに `IGNORED`（`email_delivery_attempt_id` あり）で保存し、その後 `BLOCKED` になったJobを `API-ADM-REC-006` がそのreceiptで照合できる
- Administratorの `API-ADM-REC-006`（`SPEC-120` §28.3 の「`BLOCKED` のJobの照合」）: result `UNKNOWN` のAttemptが残る `BLOCKED` のJob（22時間の期限、Business DBの復元のどちらでも）は、そのAttemptに一致した署名検証済みのreceipt（`IGNORED`、または `UNMATCHED`）があれば、Attempt `ACCEPTED`・Notification `SENT`・Job `CLOSED` になり、Consistency Review Caseは変わらない（その後 `API-ADM-REC-007` でresolveできる。成功前はresolveできない）。一致するreceiptがない、`UNPAIRED` のreceiptしかない、別のAttemptに一致したreceiptしかない場合は `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` で、Job `BLOCKED`・Notification `FAILED_RETRYABLE`・Attempt result `UNKNOWN` は変わらず、retryable pathへも戻らない。Webhookの受信・`REL-WHK-009` の再照合・`REL-EML-009` のprobeは、同じreceiptがあっても `BLOCKED` のJobを変えない
- `SENT` blind resend禁止
- result `UNKNOWN` のAttemptが残るNotificationのmanual retryは `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN`
- manual retry preconditions
- cancel only unsent/non-in-flight
- result `UNKNOWN` のAttemptが残る `BLOCKED` のJob（22時間の期限、Business DBの復元）のcancelは `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` で、Notification / Jobは変わらない（`SPEC-120` §34.2）

## 44. ZeptoMail webhook

- raw-body signature（`producer-signature`、HMAC-SHA256）
- current / previous Authentication Key
- `ts` のtolerance（過去24時間・未来300秒）
- 最初の配信に `503` を返した後、同じ `ts` のまま +70分に届いた再配信を受け付けて処理し、その後の同じ再配信をdedupeする
- verified `webhook_request_id` と `event_index` の組のUNIQUE dedupe。同じ `webhook_request_id` のrequestは全体をduplicateにする
- 1 requestに2つ以上のeventが載ると、eventごとにreceiptを保存するが、どの要素もNotification / Attemptへ適用せず、receiptを `IGNORED`（`event_type='UNPAIRED'`）にする
- 競合: Jobが `CLAIMED` の間に一致するWebhookが届くと、receiptは `email_delivery_attempt_id` 付きの `UNMATCHED` で保存され、状態は変わらない。その後Send Mail応答が失われてJobが `UNKNOWN_RESULT` になると、次の `REL-EML-009` のprobeがそのreceiptを適用して `ACCEPTED` / `SENT` / `CLOSED` へ進め、receiptを `PROCESSED` にする。応答が成功して `SENT` になった場合は、`REL-WHK-009` の再照合が §28.4 を適用して `PROCESSED` にする
- `ts` だけを書き換えたreplayがdedupeで重複処理されない
- `mailagent_key` mismatch -> `IGNORED`、`event_type='AGENT_MISMATCH'`、`email_delivery_attempt_id`・`provider_message_id`・`provider_correlation_key` はNULL、状態変更なし。自Environmentの業務通知AgentのAttemptと同じ `client_reference` を持つeventでも、`REL-WHK-009` の再照合・probe・`API-ADM-REC-006` はそのreceiptを根拠にせず、`BLOCKED` のJobへの `API-ADM-REC-006` は `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN` になる
- `client_reference` によるAttempt correlation、複数一致はReview
- duplicate webhook no duplicate Domain effect
- unmatched webhook tracking。`UNMATCHED` のreceiptに §25 の形式の `client_reference` だけが `provider_correlation_key` として残り、形式に合わない値はNULLになる。後からAttemptが見つかると、保存した `provider_correlation_key` / `provider_message_id` で再照合して適用する（`SPEC-150` `REL-WHK-009`）
- invalid signature no state change
- out-of-order delivery event

**TST-EML-001:** Production Email address / Provider IDをfixtureに入れない。

---

# Part XIII — Security Test

## 45. Browser / API security

必須Case:

- HTTPS / security headers configuration validation
- CSPにscript `unsafe-inline` / `unsafe-eval`がない
- XSS payloadがplain text escaped rendering
- Admin previewも同renderer
- no `dangerouslySetInnerHTML` public content path
- protected route `Cache-Control: no-store, private`
- continuationはrelative same-originだけ
- hostile Host / forwarded hostをabsolute URL authorityにしない
- `javascript:` / `data:`等dangerous scheme拒否
- Cookieを使う認証中継はProvider CSRF / state + exact Origin。業務mutationはBearer JWTのみ + exact OriginでCookie認証を受け付けない
- CSRF/Origin failure -> Hono mutation未実行
- credentialed wildcard CORS禁止
- preflightでBusiness action非実行

## 46. Database / injection / secrets

- Drizzle parameterization
- allowlisted identifier / filter / sort
- raw SQLへClient identifierを連結しない
- SQL injection payloadでquery structureが変わらない
- runtime DB principal least privilege
- Browser direct DB mutation credential不存在
- required Secret missing -> not Ready / Fail Closed
- Production SecretがClient bundle/source map/logへ出ない
- Production/nonproduction secret separation

## 47. Webhook / QR / privileged security

- Stripe raw body signature + 300秒timestamp tolerance
- ZeptoMail raw body signature + timestamp tolerance（過去24時間・未来300秒）
- invalid/replay -> no Business state mutation
- Stripe Webhookの署名検証の成功の後の拒否（JSONとして読めない、provider eventの形を満たさない、`livemode` が当該環境のStripe modeと一致しない、トップレベルの `account` が欠落・nullのいずれでもない）は `400 WEBHOOK_SIGNATURE_INVALID`（§20 のenvelope、`details: null`）で、Webhook Receiptを作らず、Business Databaseに接続・queryしない（`SPEC-110` §32 手順5、`SPEC-140` `SEC-PAY-012`）
- Stripe Webhookの旧secret（`STRIPE_WEBHOOK_SECRET_PREVIOUS`）で検証できたrequestも、timestamp tolerance外は拒否し、同じEvent IDはdedupeされる（`SEC-KEY-007`）。logの `signature_secret_slot` が `PREVIOUS`、currentで検証したrequestは `CURRENT` で、どちらもReceiptの列・snapshotに残らない。currentの未設定・空文字列と、previousがcurrentと同じ値でAPIがReadyにならず、previousの未設定・空文字列では起動する（`SPEC-180` `INF-PRV-005`、`SPEC-160` `OBS-WHK-005`）
- QR key unavailable / unknown version / AEAD auth failure -> Fail Closed
- Staff scanner raw payload persistent storageなし
- Admin/Staff least privilege
- high-risk operation requires current Role / Capability / precondition / idempotency
- last Administrator protection
- rate limit 429でDomain state変更なし
- error responseへstack/SQL/provider body/Secret非露出

**TST-SEC-001:** Security dependency failure時にAvailability目的のbypassを有効にしないことをFault Injectionでassertする。

**TST-SEC-002:** `SECURITY_FAILURE`はProduct retry対象のtemporary failureと同一視せず、Security Controlが安全に回復するまでmutationを行わない。

## 47.1 Rate limit

`SPEC-140` Part XIII、`SPEC-110` §24.1 / §56.1、`SPEC-150` §58.1、`SPEC-160` §24.1、`SPEC-180` §17.1 / §28.2 / §74.1 のTestを定義する。Test Case IDは `TC-RLM-<3-digit>-<3-digit>` とする。

**TST-RLM-001:** counting方式、atomic評価、store時刻、TTL、memory満杯、keyの内容は**実Redis**でTestする。in-memory fake、mock、別のstore engineでは証明しない。実Redisへの接続設定（`TEST_REDIS_URL`）が未設定または到達不能の場合、Testはskipせずfailする（`SPEC-180` §74.1）。Redis major versionは `INF-RLS-006` に従う。

**TST-RLM-002:** 実Redisで必ず次をTestする。

- sliding window log: 各classで、上限ちょうどのrequestは許可され、上限+1は拒否される。窓境界をまたぐ配置（固定窓なら上限の2倍通る配置）で、任意のwindow内のadmit数が上限を超えない
- burstとsustainedの両方が評価される。片方だけの超過でも拒否される
- 1回の評価に含まれる複数ruleのうち1つでも超過すれば、**その評価の全counterが変化しない**（拒否された評価がcounterを消費しない）
- `self_read` と `staff_checkin` のIP ruleは、追加ruleのIP上限（240/60秒、300/60秒）だけで評価され、IP keyにburst / sustainedは適用されない（`SEC-ABU-026`）
- 並行N requestで、上限Lに対しadmit数がL以下である（barrier付き並行harness）
- 時刻はstore側の時計で判定され、複数API processでずれても結果が変わらない
- `Retry-After` は超過した全ruleのうち最長を整数秒に切り上げた値（最小1）である
- 全counter keyにTTLがあり、TTLなしkeyが存在しない
- counter keyにraw IP、Email、Auth Subject、QR、tokenが含まれない。HMAC key versionを変えるとkeyが変わり、無keyのhashではない
- 同一identifierは同一key、異なるidentifierは異なるkeyになる（HMAC-SHA256）

**TST-RLM-003:** 次の障害を `FP.RATELIMIT.*` で再現し、いずれも `503 TEMPORARY_UNAVAILABLE` でFail Closedになること、Domain state / DB rowが変化しないこと、unlimited・process-local counterへ切り替わらないことをassertする。

- store接続不能（`FP.RATELIMIT.STORE_UNAVAILABLE`）
- 250ms超過のtimeout（`FP.RATELIMIT.STORE_TIMEOUT`）。評価を再実行しない
- `noeviction` でmemory満杯（`FP.RATELIMIT.STORE_MEMORY_FULL`）
- script実行エラー
- 短絡（circuit open）中も同じ `503` を返す。`429` と `503` が混ざらない

**TST-RLM-004:** 次をAPI層のTest（fake storeを許可）で行う。

- 評価順: 段階1（IP等。`auth_form_proxy` はその後にbody読取りと段階1b）→ 認証（token検証またはWebhook署名検証。token検証に失敗した場合だけAuthentication-failure guardを評価する）→ 段階2（subject、webhookのglobal）→ 認可確認（owner relation / Role + Capability）→ 段階3（resource / QR digest）が `SPEC-110` §24.1 の位置にある。段階1と段階2はDB accessの前、段階3は認可確認の後でDomain preconditionの前である。段階1 / 段階2の `429` / `503` の時点でEmail verified check以降へ進まず、段階3の `429` / `503` の時点でDomain preconditionとmutationへ進まない
- 段階2は、token検証とAuth Subject取得（DBなし）の後、Principal / Business Profile解決（DBあり）の前に評価される。段階2が `429` / `503` の場合、Principal解決のためのDB accessが1件も発生しない
- 評価の独立性: 段階1でadmitされ段階2で拒否されたrequestは、段階1のruleのcounterを消費し、段階2のcounterは変化しない。段階2でadmitされ段階3で拒否されたrequestは、段階1・段階2のcounterを消費し、段階3のcounterは変化しない（`SEC-ABU-013`）
- **共有resourceの枠は未認可の主体が消費できない**（`SEC-ABU-029`）: 有効なJWTを持つ一般利用者（Administratorでない主体）が `API-ADM-ROL-002` の `target_profile_ref` に特定profileを指定して繰り返しrequestしても（`403`）、`role_assignment` の対象profile枠は変化せず、正規のAdministratorの同一対象へのRole付与は `429` にならない。`high_risk_recovery` のtarget枠、`admin_mutation` のtarget resource枠、`goods_handoff` のGoods Item枠、`staff_checkin` のQR digest枠も、Staff / Admin Capabilityを持たない主体の `403` で変化しない。`qr_display` のTicket枠は、他人のTicket参照を指定した利用者の `404` / `403` で変化せず、所有者の枠を消費しない。Capabilityを持つ主体のrequestは段階3を消費し、上限+1で `429` になる。未認可の主体のrequestは、subjectとIPのruleでのみ上限が掛かる
- **無効署名のWebhookがglobal枠を消費しない**（`SEC-ABU-030`）: 無効署名のrequestを複数のsource IPから各IPの上限内で大量に送った後も、`stripe_webhook` / `resend_webhook`（ZeptoMail webhook。歴史的なclass ID）のglobal counterは変化せず、署名が正しい正規のWebhookは `429` にならず処理される。署名検証が成功したrequestは、global ruleを消費し、3,000/分の+1で `429`（`Retry-After`付き）となる。無効署名のrequestはDBへ到達しない
- `self_read` と `staff_checkin` で、段階1に評価されるのはIP ruleだけ、段階2に評価されるのはsubjectのburst / sustainedだけ、段階3に評価されるのは `staff_checkin` のQR digestだけであり、評価されるruleとその数が `SEC-ABU-026` の表どおりに固定される
- health endpointとCORS preflightは対象外で、storeへ問い合わせない
- 未一致pathと未対応methodは `public_read` のper-IP ruleだけで評価され、global ruleを消費しない
- `429` と `503` のresponseにcounter key、該当rule、Email、Auth Subject、IPが含まれない
- **段階3の評価位置と結果を、次の別々のassertで検証する**（`SEC-ABU-029`）。(a) 認可確認（owner relation / Role + Capability）が `403` / `404` で終わったrequestは、段階3のcounterを変化させない。(b) Staff / Admin operation（Role + Capabilityが認可確認）で、認可確認を通過した主体が未知のresource（例: 未知の `goods_item_ref`）を指定した場合、段階3はresourceの存在確認より前に評価・記録され、その後の `404` を返す。段階3のcounterは1件増えている。owner relationを持つself operation（`API-TKT-003`、`API-KRK-SELF-003`、`API-CHK-001`、`API-ORD-002`）では、存在しない、または他人の `ticket_ref` / `reservation_ref` / `order_ref` は、owner-safeな取得で同じ `404` となり、段階3のcounterは変化しない（取得が存在確認を兼ねる。`SEC-ABU-029`）。購入開始は、下記の事前確認の項目で検証する。(c) 段階3を通過した後に手順8以降（Domain precondition）で `404` / `409` になったrequestも、段階3のcounterを消費したままである。(d) Staff / Admin operationで、同じcounter履歴（同数のadmit済みrequest）に揃えた2つのkey、すなわち存在するresourceのkeyと存在しないresourceのkeyでは、上限内は同一にadmitされ、上限+1は同一に `429` になる。異なる履歴のkey同士の結果は比較しない
- **複数Itemのcart**（`SEC-ABU-029`、`API-RLC-006`）: 2件と50件のItemを含む `API-PUR-CART-001` で、後方のItemのresourceだけが上限（60/分）に達している場合、requestは `429` になり、**全てのresourceのcounterが変化しない**（先頭のItemのcounterも記録されない）。`Retry-After` は超過したresourceのうち最長である。全resourceに余裕がある場合は、全てのdistinct resourceのcounterが1件ずつ増え、quantityには依存しない。同一Itemの重複、Karaoke混入、50件超は `400` で、段階3のcounterを変化させない。先頭のItemだけを評価する実装、およびItemごとに別々に記録する実装はこのtestで失敗する
- **段階3のresource参照の表**（`API-RLC-007`）: table-drivenで、`SPEC-110` `API-RLC-007` の表の全Operationと `API-RLC-006` の `purchase_checkout` のOperationについて、route registryの参照定義が表と一致し、resource ruleを持つclass（`qr_display`、`staff_checkin`、`goods_handoff`、`admin_mutation`、`role_assignment`、`high_risk_recovery`、`purchase_checkout`）のOperationに表にないものがないことを検証する。各Operationで、表の参照が段階3のcounterに記録される。同じclassで同じ参照の種類を持つOperation（`high_risk_recovery` の `API-ADM-PAY-001` / `API-ADM-REC-004` / `API-ADM-REC-005` の `order_ref`、`API-ADM-EML-004` / `API-ADM-EML-005` / `API-ADM-REC-006` の `notification_ref`）は同じcounterを共有し、classが異なる同じ参照（`admin_mutation` と `qr_display` の `reservation_ref`）は共有しない。参照を持たないOperation（`API-ADM-CNT-005` / `API-ADM-CNT-011` / `API-ADM-CNT-019` / `API-ADM-KRK-003`）は段階3のcounterを変化させず、subject ruleだけで評価される。`API-ADM-CNT-002` は固定識別子で評価される。`API-KRK-SELF-003` は `reservation_ref` で評価され、他人のReservationは `404` で段階3のcounterを変化させない。
- **`API-ADM-ROL-003` の対象profile**（`SEC-ABU-029`）: `API-ADM-ROL-002` と `API-ADM-ROL-003` が、同じ対象profileのper target profile枠（5回/10分）を共有する。Role + Capabilityを持たない主体の `API-ADM-ROL-003` は `403` で、対象profileを解決する照会も行われず、枠も変化しない。存在しない `role_assignment_ref` は `404` で、段階3を記録しない。
- **購入開始の認可確認の位置**（`SEC-ABU-029`、`SEC-ABU-017`）: `purchase.start` の確認より前の手順（認証、メール確認、Business Profile解決）または `purchase.start` の確認（Guestは `purchase.start` がDeny）で拒否されたrequestは、事前確認にも段階3にも到達せず、段階3のcounterを変化させない。`purchase.start` の確認に成功した後に、事前確認、段階3、手順8の順で評価される。
- **購入不成立の要求が共有商品枠を消費しない**（`SEC-ABU-029`）: 認証済みの5主体が、購入不成立になる数量や未知のUUID（1 requestで50件）を指定したcartを連投しても、実在する商品の段階3counterは変化せず、その後の正規購入は `429` にならない。未知のUUIDでRedisのcounter keyは増えない。全対象が購入可能と判定された場合だけ段階3が記録される。事前確認が購入可能でTransactionが失敗した場合は、段階3が記録されたままである。事前確認が購入不可の場合、Transactionが権威的な `409`（`item_failures`）を返す。ただし、lock後に読めたItemのうち非公開でない（`NOT_PUBLIC_OR_NOT_FOUND` に当たらない）Itemの `currency` が2種類以上ある場合（非公開のItemの `currency` は比べない。`UCR-030-007`。`SPEC-110` `API-PUR-CART-001` のCurrency、`UCR-030-002`）は `500 INTERNAL_ERROR` となる。この例外を次の3つのケースで検証する。(i) 事前確認で全Itemが購入可能で、事前確認の合計（`currency` を見ない）が金額の上限（`SPEC-030` `BR-SAL-011`）以下で、段階3を通過した（`429` / `503` で終わらない）通貨混在のcartは、段階3のcounterが記録された後に `500` となり、counterは記録済みのままである。段階3で `429` となる通貨混在のcartはtransactionへ進まず、`500` にならない。(ii) 販売停止中など購入不可のItemを含む通貨混在のcartは、段階3を評価・記録せず、`409` ではなく `500` となる。(iii) 全Itemが購入可能でも事前確認の合計が金額の上限を超える通貨混在のcart（例: 通貨の異なる単価50,000,000の商品を数量1ずつ3件。`UCR-030-006`）は、段階3を評価・記録せず、`422` ではなく `500` となる。いずれもOrder / Allocation / replay記録を残さない。全Itemが購入可能でも、事前確認で読んだ単価と要求数量の合計が金額の上限（`SPEC-030` `BR-SAL-011`）を超えるcart（例: 同じ通貨で単価50,000,000の異なる商品を数量1ずつ3件。`UCR-030-006`）は、段階3を評価・記録せず、`422 DOMAIN_RULE_VIOLATION` となり、Order / Allocation / replay記録を残さないこと。認証済みの5主体がそのcartを連投しても、その商品の段階3counterは変化せず、その後の正規購入は `429` にならないこと。合計がちょうど上限のcartは段階3を記録して購入を開始できること。事前確認はOrder / Allocation / Hold / counterを書かず、lockも取らない
- **UUIDの表記揺れ**（`SEC-ABU-015`）: 同じUUIDの大文字・小文字・混在の `offering_ref` / `goods_ref` / `slot_ref` / `order_ref` / `goods_item_ref` が、同じcounter keyを消費し、共有上限が分裂しない。cartでも、大文字小文字だけが異なる同一kind＋参照の重複は `400 VALIDATION_FAILED` になる
- **無効JWTの署名検証の負荷**（`SEC-ABU-033`）: 構造が不正なtoken（長さ超過、区間数不正、許可されない `alg`、`kid` 欠落、`iss` 不一致、期限切れ）は、署名検証を1回も実行せずguardに数えられる。構造が正しく署名が無効なtokenについては、署名検証の実行回数と同時実行数を計測して、次を検証する。(a) **並行requestで検証枠が成立する**: guard counterがlimit未満のIPから、構造が正しく署名が無効なtokenを200件、同時に送る（storeの応答を遅延させたfake storeで、全requestがguard counterの記録前の同じ失敗数を読む状況をつくる）。通常枠で同時に実行される署名検証は8件以下で、この並行送信での通常枠の署名検証の合計は8件を超えない（limit未満の失敗数を全requestが読んでも、200件全てが署名検証されない）。残りは制限枠に回り、IPごとの毎秒10回を超えて署名検証されず、bucketが空の間は署名検証を行わず `429`（`Retry-After: 1`）となり、guardに数えない。(b) 失敗数がlimitに達しているIPの無効tokenは、制限枠（IPごとに毎秒10回、process全体で毎秒50回）の範囲でだけ署名検証され、bucketが空の間は署名検証を行わず `429` になる。(c) **1つのIPでprocess全体の枠を使い切れない**: 失敗数がlimitに達した1つのIPが無効tokenを送り続けても、署名検証は毎秒10回までで、process全体の枠（毎秒50回）は使い切られず、limitに達した別のIPの有効tokenは署名検証されて処理される。limitに達した5つ以上の異なるIPが同時に送り続けるとprocess全体の枠が尽き、limitに達しているIPの有効tokenは署名検証を行わず `429`（`Retry-After: 1`）となり、guardのcounterを変化させない。IPごとのbucketの保持数が上限（1,024）のとき、新しいIPのrequestは制限枠に入れず `429` になる。(d) 失敗数がlimit未満で並行も8件以下のIPの有効tokenは、他のIPが制限枠を使い切っていても通常枠で検証され、影響を受けない。(e) 同時検証slotは、検証の成功・失敗・接続切断・timeoutのどれでも解放され、解放されずに残らない。(f) 正規のNAT共有利用（同一IPの多数のStaffの通常の同時操作。同時に8件以下）は、制限枠へ回らない。(g) **上限はAPI processごと**: 2つのAPI process（共有のfake storeを使う）に同じIPの無効tokenを並行に送ると、同時検証slot・制限枠・bucketの保持数は各processで独立に適用され（各processで通常枠の同時実行は8件以下）、guard counterは共有storeの1つで、limitを超えて記録されない。IPごとのbucketの保持数が上限の間、新たにlimitに達したIPのtokenは有効でも `429` になる（保持は60秒で破棄される）。
- **identifier ruleが他IPの本人を妨害しない**（`SEC-ABU-024`）: 攻撃者のIP Aが、被害者のemailを指定した `auth_form_proxy` のPOSTを5回送って `429` になった後も、別のIP Bからの被害者本人の同じemailのPOST（ログイン、OTP、password reset）は `429` にならずProviderへ中継される。IP Aは同じemailでは `429` のままで、IP Aから別のemailを指定したPOSTはidentifier ruleでは拒否されない（per-IP ruleは別に評価される）。同一IP内の同じemailは同じ枠を共有する。identifierを取り出せないrequestはidentifier ruleだけが省略される
- **IP上限超過中のslow bodyが読取りを占有しない**（`SEC-ABU-031`）: IPのper-IP ruleが超過している間、そのIPから本文を送信し切らないPOSTを並行に大量に送っても、bodyは読み取られず、body読取りのslotは消費されず、即座に `429` が返り接続が閉じる。IP上限内のIPでは、同時読取りがIPごとに3件、またはprocess全体で256件を超えるrequestは `429`（`Retry-After: 1`）になり、bodyを読まない。この拒否はrate limit storeを呼ばず、`rule_category=concurrency` の `rejected` として観測される。slotは応答完了・打切り・接続切断で必ず解放される。同一IPからの正規の同時ログイン（上限内）は拒否されない
- **`auth_form_proxy` の早期拒否は接続を閉じる**（`SEC-ABU-031`）: Client IPを導出できない `503`、rate limitの構成が欠けている `503`、段階1の `429` / `503` のいずれも、bodyを読まず `Connection: close` で応答する
- **health endpointの検査コスト**（`SEC-ABU-018`、`INF-HLT-005`）: `/internal/health/ready` を連続して多数回requestしても、DB・Redis・外部serviceへのcallはrequest数に比例せず、背景のprobeの実行回数（最大30秒間隔、同時1件）だけである。最初のprobe完了前はReadyにならない。probeが90秒を超えて更新されなければReady=falseになる。経過時間は単調時計で測られ、壁時計が過去へ戻っても、probeが停止していれば90秒後にReady=falseになる。responseは内部状態を含まない。
- **Goods Handoffのpreview**（`API-RLC-005`）: `API-STF-GDS-002` は `self_read` で評価され、`goods_handoff` のcounterを変化させない。同じ `goods_item_ref` を1分に10回以上previewした直後でも、`API-STF-GDS-001` のcompleteは `goods_handoff` のGoods Item枠（10回/分）に余裕があり `429` にならない
- `/auth/*` の経路別class（`SEC-ABU-027`、`SEC-ABU-028`）: `GET /auth/get-session`、`GET /auth/token`、`POST /auth/sign-out` は `auth_session`、`GET /auth/verify-email`、`GET /auth/magic-link/verify` は `auth_callback`、それ以外の許可されたroute（`POST /auth/email-otp/verify-email` を含む）は `auth_form_proxy` で評価される。同一IPからの並行する正常なセッション参照が `auth_session` の上限内であれば `429` にならず、同一IPの `auth_form_proxy` の試行が上限に達しても、`auth_session` のrequestは影響を受けない。逆に `auth_session` の上限に達しても `auth_form_proxy` のcounterは変化しない
- 認証完了GETの共有IP（`SEC-ABU-028`）: 同一IPから `auth_form_proxy` の試行を上限（10回/10秒）まで消費した後でも、`GET /auth/verify-email` と `GET /auth/magic-link/verify` の有効な確認リンクのrequestは `429` にならず、`auth_callback` の上限内で通る。`auth_callback` の上限に達しても `auth_form_proxy` と `auth_session` のcounterは変化せず、`auth_form_proxy` の消費も `auth_callback` のcounterを変化させない。`POST /auth/email-otp/verify-email` は `auth_callback` ではなく `auth_form_proxy` で評価される
- login identifierの正規化（`SEC-ABU-024`）: 大文字小文字、前後の空白、Unicode NFKCで一致する全角半角が、同一のcounter keyに集約される。文字列でない値（欠落、`null`、数値、配列、object）、空、320文字超は取り出せなかったものとして扱われ、identifier ruleだけが省略される
- `auth_form_proxy` のlogin identifierはJSON bodyの `email` から取り出され、上限（64 KiB・3秒）超過、JSON不正、`email` 欠落のときはidentifier ruleだけが省略され、per-IP ruleは常に評価される（`SEC-ABU-024`）。per-IP ruleは**bodyの読取りより先**に評価され、identifier ruleはbody読取り後の段階1bで評価される。段階1bでidentifier ruleが拒否してもper-IPのcounterは消費されたままである（`SEC-ABU-013`）
- 段階1（`auth_form_proxy` の段階1bとbody読取り上限を含む）の `429` / `503` は、exactなWeb originに対してだけ `Access-Control-Allow-Origin` と `Access-Control-Expose-Headers: X-Request-Id, Retry-After` を返し、他のOriginやOriginなしにはCORS headerを付けない。`/api/v1/*` では `Access-Control-Allow-Credentials` を付けず、`/auth/*` ではexactなWeb originに対してだけ `Access-Control-Allow-Credentials: true` を付ける（`SEC-ABU-025`）

**TST-RLM-005:** Authentication-failure guardを次のとおりTestする。

- token検証に失敗したrequestだけを数え、有効tokenのrequest、Email未検証、Authorization denial、Business Rule失敗は数えない
- `Authorization` headerの欠落・形式不正、署名・期限・issuer等が無効なtokenは数え、認証基盤に到達できずtokenの有効性を判定できなかった場合は数えない（`SEC-ABU-020`）
- **共有IPの有効tokenがguardの失敗数で拒否されない**（`SEC-ABU-021`）: 同一IPから無効tokenを `auth_failure_guard_operator` のlimitまで送ってguardを使い切った後でも、同じIPの正規のStaff / Administratorの有効なJWTによる `goods_handoff` / `admin_mutation` 等のrequestは、制限枠（IPごとに毎秒10回、process全体で毎秒50回）に余裕がある間は署名検証されて `429` にならず、段階2へ進んで処理される。そのrequestはguardのcounterを変化させない。attendee向けguardでも同様である。**制限枠が尽きている間**は、同じIPの有効tokenは署名検証を行わず `429`（`Retry-After: 1`）になり、guardのcounterを変化させない（`SEC-ABU-033` (d)）。
- guardは段階1で読み取られるだけで、記録も拒否もされない（読取り結果とslotの取得結果は署名検証枠の選択にだけ使われる）。構造検査または署名検証に失敗したrequestだけが、guardを1回の評価として評価する: limit内なら記録して `401`、limit+1回目の失敗は記録せず `429` になる。有効tokenのrequestは、guardの失敗数そのものでは拒否されず、署名検証枠（通常枠または制限枠）の結果で処理される
- guardの評価でstoreに到達できない場合は、失敗requestが `503` になる（`SEC-ABU-019`）
- guard対象classの判定は、`ratelimit.decision.completed` と `r39x_rate_limit_decisions_total` の両方で、routeのclassではなくguardのClass IDを `class_id` として記録する。`ratelimit.decision.completed` のActorは、評価の段階が持つ情報だけで決まり、rate limitのためのDB参照は行われない（`SPEC-160` §24.1）。段階1・guard（署名検証の制限枠による拒否を含む）・Webhook classの拒否は `GUEST`（`actor_ref=null`）、段階2の拒否は `AUTHENTICATED_USER` と検証済みAuth Subjectの§11 fingerprint（Roleと、Business Profile Public Referenceを持たない。`STAFF` / `ADMINISTRATOR` と表示しない）、段階3の拒否だけが解決済みのActor TypeとBusiness Profile Public Referenceを持つ。Staff / Administratorの段階2の拒否と段階3の拒否で、`actor_type` が異なることを確認する。raw Auth Subjectがlogに出ないことも確認する（`OBS-SEC-007`）
- JWKSのcacheしたkeyは、600秒（単調時計）で再検証され、JWKSから削除・差し替えられたkeyで署名されたtokenは、期限後に受け付けられない。再検証できない場合は、期限切れのkeyを使わず `503 AUTH_SERVICE_TEMPORARY_FAILURE` になり、guardに数えない。時計が前後に補正されても、30秒の間隔と600秒の期限の判定が変わらない
- `auth_failure_guard_attendee` と `auth_failure_guard_operator` が独立して設定・評価される
- 並行する失敗requestでも、guardは他のruleと同じくatomicで、limitを超えて記録しない（overrunを許容しない）
- 未知の `kid` のtokenを大量に送っても、JWKS refreshはprocess単位でsingle-flight、30秒間隔を超えて起動せず、refresh中・間隔内のrequestは待たずに `503 AUTH_SERVICE_TEMPORARY_FAILURE` となり、guardに数えない。cacheのkeyで検証できる有効tokenはrefreshの影響を受けない（`SPEC-150` `REL-AUTH-002`）

**TST-RLM-006:** 設定をtable-drivenでTestする。`RATE_LIMIT_CONFIG` が、欠落・0・負数・非整数・parse不能・canonical ceiling超過・Class ID欠落のいずれかなら、staging / productionでReady=falseになり、暗黙fallbackしない。`TRUSTED_PROXY_HOPS` が未設定・負数・非整数ならReady=falseで、`0` はdirect peerを意味する有効値である。追加ruleの `window_seconds` がcanonical値と異なる場合（短縮も延長も）もReady=falseになる。例えば `auth_form_proxy.identifier`（5回/600秒）を `limit=5, window_seconds=1` にしても検証を通過しない。`limit` だけをceiling以下に下げる設定は通る。`RATE_LIMIT_HMAC_KEY` / version欠落でReady=falseになる。development / testではceiling以下の小さい値を設定できる。

**TST-RLM-007:** `SPEC-110` §56.1 の割当をTestする。全canonical Operation IDがexactly 1つのClass IDに属し、割当表にないOperation IDをrouteとして登録するとstartupおよびtestで検出される。割当表のClass ID（Operation用の15個。`auth_session`、`auth_callback`、`auth_form_proxy` を含む）が、`SPEC-140` §68のClass ID集合から `auth_failure_guard_attendee` / `auth_failure_guard_operator` を除いた集合と一致する。guard 2種は割当表のclassではなく、§68.1の対象class（`purchase_checkout`、`qr_display`、`profile_mutation`、`goods_handoff`、`admin_mutation`、`role_assignment`、`high_risk_recovery`）に付随するため、割当表との一致とは別に、§68にguard 2種のClass IDが存在することと、各guardの適用先が§68.1の表のとおりであることをTestする（`TST-RLM-005`）。

`/auth/*` の許可routeをTestする（`API-RLC-004`）。実装の許可リスト（method、path、Class）が `SPEC-110` §23.1の許可表（15経路）と完全に一致する。表にない経路を実装が持つ、表の経路が実装にない、またはClassが異なる場合は、startupとtestが失敗しReadyにならない。Operation IDを持たない経路が `auth_form_proxy` として暗黙に通らない。表にないmethod / pathは `405` / `404` となり、`public_read` のper-IP ruleだけで評価される。

**TST-RLM-008:** Client IP導出をTestする。`TRUSTED_PROXY_HOPS` が `N` のとき、信頼するproxyがN段付与した部分だけからClient IPを導出し、Clientが偽装しうるforwarded headerの部分を採用しない。`0` ではforwarded headerを一切採用せずdirect peerを使用する（`SEC-API-024〜025`、`SEC-API-030`）。参照するheaderは `X-Forwarded-For` だけで、右から `N` 番目を採用する。`N=0`、header欠落、要素数が `N` 未満、または解釈できない要素のときはdirect peerを使用し、direct peerも得られない場合は `503 TEMPORARY_UNAVAILABLE` になる（`SEC-API-031`）。具体的なheader名と段数はRailway ingressの外部事実であり（`SPEC-180` §17.2 #1）、Testはfixtureで定義した合成headerだけを使用する。導出したClient IPは `SEC-API-032` で正規化される: 同じ/64に属するIPv6の複数addressは同じcounter keyになり、per-IP ruleをaddressの変更で回避できない。IPv4-mapped IPv6は対応するIPv4と同じkeyになる。異なる/64、およびIPv4は別のkeyになる。

**TST-RLM-009:** rate limitのeventとmetricをTestする。`ratelimit.decision.completed` は `rejected` / `store_unavailable` のときに出力され、共通 `result` は `REJECTED` / `FAILED`、`error_code` は `RATE_LIMIT_EXCEEDED` / `TEMPORARY_UNAVAILABLE` になる。`allowed` はmetricのみである。`r39x_rate_limit_decisions_total` はlabelが `SPEC-160` §40 の許可集合に収まり、counter key・IP・subjectを含まない。`store_unavailable` はsampling dropされない。`rule_category` は `SPEC-160` §24.1 の対応どおりである: burst / sustainedに加え、`self_read` / `staff_checkin` のIP上限（`IP N/min`）は `sustained`、段階3のresource / QR digest / targetと、`auth_form_proxy` の (IP, 正規化identifier) の組のruleは `resource`、`public_read` とWebhook classのglobal ruleは `global`、guardのlimit到達は `guard`、body読取りslotと署名検証の制限枠（process全体・IPごと・保持上限）は `concurrency`（storeを呼ばない）である。段階1のguard counter読取りは判定として数えず、`ratelimit.decision.completed` も `r39x_rate_limit_decisions_total`（`allowed` を含む）も変化しない。guardの判定は、失敗したrequestの評価1回につき1件である。guard対象classの制限枠による拒否は、guardのClass IDで `concurrency` の `rejected` として観測される。`store_unavailable` の `class_id` は、評価しようとしたruleを持つclass（guardの評価・読取りはguardのClass ID）である。Client IPを導出できない `503` は、routeのclass（未一致pathと未対応methodは `public_read`）で `ratelimit.decision.completed`（`FAILED` / `TEMPORARY_UNAVAILABLE`）として観測されるが、`r39x_rate_limit_decisions_total` には数えられず（`store_unavailable` の件数が増えず）、storeが正常なら `OBS-ALT-041` は発火しない。

**TST-RLM-010:** rate limitのTestのgroupは、本書 §67 のCanonical groupだけを使い、新しいgroupを定義しない。割当は次のとおりである（`SPEC-180` `INF-TST-004`）。

| Test | group | 備考 |
|---|---|---|
| `TST-RLM-001`〜`TST-RLM-003` | G5 security | 実Redis（`TEST_REDIS_URL`）。Pull Requestとmerge commitの必須gate（G1..G8）に含まれる。`TST-RLM-002` の並行Testはbarrier付きの決定的なCaseで、G5で実行する。G10は必須としない |
| `TST-RLM-004`、`TST-RLM-005`、`TST-RLM-007` | G4 api | 評価順、段階3の参照、guardと署名検証枠、Operation→class割当、`/auth/*` の許可表。fake storeを許可する（counter・atomic・TTL・memory満杯・時刻は `TST-RLM-002` が実Redisで担う） |
| `TST-RLM-006`、`TST-RLM-008` | G1 unit | 設定の検証とClient IP導出（pure function）。設定不正でReady=falseになること（起動・readiness）はG4でも確認する |
| `TST-RLM-009` | G7 observability | event、metric、`rule_category`、`class_id` |

---

# Part XIV — Reliability / Unknown Result / Recovery Test

## 48. Failure classification

次の7 classをtable-driven Testする。

```text
SUCCESS
TEMPORARY_FAILURE
PERMANENT_FAILURE
UNKNOWN_RESULT
CONFLICT_LOSER
CONSISTENCY_FAILURE
SECURITY_FAILURE
```

入力failure、retry eligibility、same Business Cause、same Provider key、新Attempt可否、Review要否を`SPEC-150`と一致させる。

## 49. Timeout / retry

Testは `SPEC-150` の値を再定義せず、そのままexpectationに使用する。

| Area | Canonical expectation to test |
|---|---|
| Auth remote | 3秒/call |
| DB pool acquire | 2秒 |
| normal DB statement | 5秒 |
| Admin/reconciliation read | 10秒 |
| DB lock wait | 1秒 |
| Business DB transaction wall clock | 8秒 |
| Stripe API | 10秒 |
| ZeptoMail Send Mail API | 10秒 |
| Email claim | 120秒 |
| reconciliation item | 15秒 |
| webhook soft/hard | 6秒 / 8秒 |
| Admin manual recovery | 15秒 |

Retry matrixも `REL-RTY-*` のinitial / multiplier / max / jitter / attempts / elapsedをtable-drivenに検証する。次はTest oracleとして `SPEC-150` をmirrorする。

| Retry class | Initial | Multiplier | Max delay | Jitter | Max automatic attempts | Max elapsed | Exhausted |
|---|---:|---:|---:|---|---:|---:|---|
| DB `40001` | 50ms | 2 | 400ms | full | 4 transaction attempts total | 2s | 503 |
| DB `40P01` | 100ms | 2 | 800ms | full | 4 total | 3s | 503 |
| DB lock timeout `55P03` | 50ms | 2 | 400ms | full | 4 transaction attempts total | 5s | 503 |
| DB connection acquisition | 100ms | 2 | 500ms | full | 3 connection attempts | 3s | 503 |
| Neon Auth temporary | 100ms | 2 | 500ms | full | 2 remote attempts | 7s | 503 / worker reschedule |
| Stripe Checkout create/recovery | 500ms | 2 | 5s | full | initial + 4 same-key | 30s | Unknown / Review path |
| Stripe read-only lookup（`REL-PAY-016` の手順のlookupを除く） | 250ms | 2 | 2s | full | 4 | 15s | scheduled reconciliation |
| Stripe Checkout Session expire（`REL-PAY-016` の手順。`SPEC-110` §30） | — | — | — | — | 1 call（前後のlookupも各1 call） | 1 callにつき10s（最大3 call） | lookup 1回で判定。未確定は `424` |
| Refund provider write | 1s | 2 | 5s | full | initial + 2 same-key | 20s | stop writes; read-only reconcile |
| Stripe verified webhook processing | 5s | 2 | 5m | full | 6 internal | 30m | Review |
| ZeptoMail rate limit clearly not accepted | 30s | 2 | 10m | full | 8 new Delivery Attempts | 45m | BLOCKED / Admin retry |
| ZeptoMail 5xx/timeout/reset | 30s | 2 | 30m | full first phase | 8 reconciliation probes (no resend) | 4h | long reconciliation |
| ZeptoMail Unknown long phase | 1h | fixed | 1h | ±10% | 18 reconciliation probes (no resend) | 22h from first call | BLOCKED + Review |
| Notification recipient Auth lookup | 30s | 2 | 15m | full | 10 | 2h | BLOCKED |
| Abandoned Email claim before provider call | 30s | 2 | 5m | full | 3 recoveries | 15m | BLOCKED + Review |
| ZeptoMail webhook DB failure | 5s | 2 | 5m | full | 6 | 30m | Review |
| Reconciliation transient read | 30s | 2 | 10m | full | 6 | 1h | manual/review |

**TST-REL-001:** Provider SDK retryとapplication retryを同時に有効化しないconfiguration Testを持つ。

**TST-REL-002:** retry layerは1 logical operationにつき最大1層であることをcall-count assertionで検証する。

## 50. Provider Result Unknown

必須Fault scenarios:

1. Stripe Checkout create request may have reached provider then timeout。
2. Refund provider accepted then response loss。
3. ZeptoMail timeout / reset / 5xx。
4. DB COMMIT sent then acknowledgement loss。
5. Provider success then DB persistence failure。
6. Stripe Checkout createの同じkeyの再送の途中、または結果を保存するtransactionの前にprocessが停止し、Attemptが `PENDING` のまま残る（`provider_request_started_at` から60秒を過ぎたら、購入の継続とscheduled reconciliationが同じtransactionで `UNKNOWN` に変えてから扱う。購入の継続はProviderを呼ばずに `424 STRIPE_TEMPORARY_FAILURE` を返し（変換をした要求は、keyに期限内の記録がなければ記録（`SPEC-110` §18.1）を書く。起点を記録した元の要求と同じkey・同じdigestで60秒の後に再送した場合はreplayであり、既存の記録を1件のまま保持して変換し（request digest・結果の参照・作成時刻が変わらず、一意制約の競合でrollbackしない）、`424` を返す。その後の同じkey・同じdigestの再送はreplayとして改めて判定して `424`、別のdigestは変換をせずに `409 IDEMPOTENCY_KEY_REUSED`、変換をしない要求は記録を作らない）、同じkeyの回復（read-only lookupとsame-key result recovery）はscheduled reconciliationだけが、§21.1 の30秒の期限を適用せず起点から30分まで行う。60秒以内の `PENDING` は変えない。`SPEC-150` `REL-PAY-013`・§21.1・§21.2、`UCR-150-007`）。
7. Attemptを作るtransactionのcommitの後、最初のStripe callの前にprocessが停止する。起点（`provider_request_started_at`）はcommit済みで、6と同じく扱う（起点から30秒を過ぎていても、scheduled reconciliationが60秒を過ぎた後に同じkey・同じparamsで回復する。`SPEC-150` §21.2）。起点が `NULL` の `PENDING`（Providerを呼んでいない）は、購入の継続が同じtransactionで起点を記録して同じkeyで呼び、新しいAttempt・keyを作らない。既にある起点を上書きしない（`SPEC-150` `REL-PAY-013`、`SPEC-100` §20）。
8. 起点をcommitした直後（またはcommitの前）にprocessが停止し、起点から60秒を過ぎてscheduled reconciliationが同じkeyで呼び始めた後に再開する。元の処理は各callの直前の30秒の期限の確認でProviderを呼ばず、Attemptを変えない。期限の基準は起点を記録するtransactionの前に読んだ単調時計で、commitまでの遅延も含めて数える。確認と送信の間の停止で同じkeyのcallが重なった場合も、Sessionは1つで、処理中を示すProviderの `409` は `UNKNOWN_RESULT` とし、Attemptを `FAILED` にせず新しいAttempt・keyを作らない（`SPEC-150` §21.1、`REL-PAY-013`）。停止と再開はclockの制御とlock hookで決定論的に作る（`TST-CON-001`）。
9. 起点の記録の後、最初のStripe callの前にprocessが停止し、起点から60秒を過ぎてscheduled reconciliationが同じkey・同じparamsでsame-key result recoveryを行い、Provider doubleがminimum expiry制約による `400` `invalid_request_error` を返す。Attemptは `UNKNOWN` のまま（`FAILED` にしない）で、新しいAttempt・keyを作らず、購入の継続は `424` を返す。照合は起点から30分まで続き、確定しなければOrderを `REVIEW_REQUIRED` にしてConsistency Reviewを作る（`REL-PAY-005`）。以前のcallでSessionが作られていて保存済みの結果が返る場合は、transaction Bの条件で判定する（`SPEC-150` §21.2、`SPEC-070` §11）。
10. scheduled reconciliationの判定不能と `FAILED`（`SPEC-150` `REL-PAY-014`・`REL-PAY-015`・`REL-REC-020`、`UCR-150-008`・`UCR-150-009`）。Provider doubleで次をそれぞれ確かめる。(a) same-key result recoveryが返したSessionの金額・通貨・`expires_at`・`created` + 30分のいずれかが不成立、Session IDが別のOrderのPayment Bindingにある（読取りと一意制約 `23505` の両方）、このAttemptのPayment BindingのSessionが違う: 起点から30分を待たず、Payment Bindingを保存せず、Attemptは `UNKNOWN` のまま、Order `PREPARED` / `AWAITING_PAYMENT` は `REVIEW_REQUIRED` になり、同じtransactionでreason `PAY_BINDING_INCONSISTENT`、`dedupe_key` `r150:PAY_BINDING_INCONSISTENT:checkout_attempt:<attempt_public_ref>:epoch-1`、対象FK `checkout_attempt_id`・`order_id`、`details` は `condition`（`REL-REC-020` の表の値）と `provider_status`（lookupの前に判定した場合はsame-key result recoveryの応答のSessionの `status`、`23505` などlookupの後に見つけた場合はlookupの `status`。応答が `open` でlookupが `complete` なら `complete`）だけのCaseが1件できる。`23505` でも例外で終わらずCaseが残る。(b) Orderの状態・Payment Deadline・Allocation / Hold・Karaokeの時間条件の理由でbindできず、lookupが `open` / `complete`: 即時に `PAY_CHECKOUT_RESULT_UNRESOLVED`（`provider_status` はlookupの `status`）。終端のOrderはStateを変えずCaseだけを作る。(a) の条件と同時に成り立つ場合は (a) のreasonになる。(c) (b) と同じでlookupが `status=expired` かつ `payment_status=unpaid`: Attemptは `FAILED`、Order・Allocation・Holdは変わらず、Caseはできない。lookupが失敗した場合と、`expired` でも `unpaid` でない場合は `UNKNOWN` のままでCaseもない。Orderが `PREPARED` で資源が有効でも、same-key result recoveryの応答が `open` でbindの前のlookupが `status=expired` かつ `payment_status=unpaid` なら、Payment Bindingを保存せず、Attemptは `FAILED`、Orderは `PREPARED` のままで、`PAY-CHK-010` の新しいAttemptを作れる。同じ条件でlookupが失敗した場合はbindせず、Attemptは `UNKNOWN` のまま照合を続ける。lookupが `open` ならbindしてOrderは `AWAITING_PAYMENT` になる（lookupはtransaction Bの前に1回呼ばれる）。lookupが `open` を返した後、transaction Bのlockの取得後までに単調時計で15秒を超えた場合（単調時計のdoubleとbarrier hookで作る。ちょうど15秒ではbindする）は、Payment Bindingを保存せず、Attemptは `UNKNOWN`、Orderは `PREPARED` のままでCaseもなく、次のscanでsame-key result recoveryとlookupからやり直す。lookupが `complete`、または `status=expired` かつ `payment_status=unpaid` の場合は、15秒を超えても、それぞれbind、`FAILED` になる。(b) のCaseを記録した後も、起点から30分以内はscanから除かずに照合し（scanから除く実装でも、除くのは起点 + 30分を過ぎたAttemptだけ）、30分以内にlookupが `status=expired` かつ `payment_status=unpaid` を返した場合は、Attemptが `FAILED` になり、Caseはunresolvedのまま、Orderは `REVIEW_REQUIRED` のまま変わらない。その後、§42 のOrder `REVIEW_REQUIRED` の照合は、Provider doubleを呼ばずに（呼出しが0回）Orderを `PAYMENT_FAILED` にし、同じtransactionでAllocation / Holdを解放する。それまで `API-ADM-REC-007` はCaseをresolveせず（`409 CONSISTENCY_REVIEW_REQUIRED`）、`PAYMENT_FAILED` の後は、Provider doubleを呼ばずに（呼出しが0回）resolveできる。終端のOrderに付いた (b) のCaseも、その後にAttemptが `FAILED` になれば、Provider doubleを呼ばずにresolveできる。Attemptが `UNKNOWN` のままのCaseは、Orderが終端でも `API-ADM-REC-007` でresolveされない（`409 CONSISTENCY_REVIEW_REQUIRED`）。同じ照合は、`REVIEW_REQUIRED` のOrderに（`is_active` によらず）Payment Bindingの行がある場合、またはCheckout Attemptのいずれかが `FAILED` でない場合（`UNKNOWN` のAttemptがある場合を含む）は、この遷移をしない。(d) same-key result recoveryの `400`（minimum expiry、idempotencyの不一致）、timeout、`5xx`、`429`、`401` / `403`: 30分まで `FAILED` にもCaseにもならず、起点 + 30分を超えた次の照合はProviderを呼ばずに `PAY_CHECKOUT_RESULT_UNRESOLVED`（`condition` `UNRESOLVED_AFTER_30_MINUTES`、`provider_status` `unavailable`）とする。(e) 同じincidentの再実行はCaseを増やさず `details` を変えず、Orderの遷移も1回だけ。Review後のAttemptをscanから除かない場合も、(a) のCaseの後に起点 + 30分を超えた照合は新しいCaseを作らず、Caseは1件のままで、`consistency_review.lifecycle.changed` も出さない（同じkeyへの並行のINSERTが一意制約で収束した場合だけ `DEDUPE`）。resolveの後の再発は `epoch-2` の新しいCase（`RECURRENCE`）になる（Attemptが `UNKNOWN` のままresolveされた状態は通常の操作では生じないため、fixtureで作る）。(f) 判定の後、記録の前に別の経路がAttemptを `SUCCEEDED` / `FAILED` にした場合は、lockの後に読み直して何も書かない。race windowはbarrier / lock hookで作る（`TST-CON-001`）。

各scenarioで共通assert:

- `UNKNOWN_RESULT`として扱う。
- new Business Causeなし。
- new Provider Idempotency Keyなし。
- duplicate Refund / Checkout / Email sendなし。
- current Business Database state / Provider Authorityをread-only reconcileする。
- resolution可能ならexisting resultへ収束。
- resolution不能ならConsistency Review / manual boundary。

**TST-REL-003:** `UNKNOWN_RESULT`中にdifferent Transport keyで同一critical operationを実行しても別Business Causeを作らない。

## 51. Reconciliation matrix

`SPEC-150`のcanonical reconciliation対象をすべてTest responsibilityへ含める。次はTest oracleとしてstuck threshold / cadenceをmirrorする。

| Target | Testするthreshold / cadence | Automatic action expectation |
|---|---|---|
| Order `PREPARED` | created >5m, every 2m | provider未開始かつexpiry明確時のみ上流terminal処理 |
| Checkout Attempt `UNKNOWN`（60秒を過ぎた `PENDING` を含む。`REL-PAY-013`） | immediate, every 1m, max 30m | same-key result / Binding recovery。再利用不能が明確なら `FAILED`（`REL-PAY-014`）。即時の判定不能と30分の超過はReview（`REL-PAY-015`） |
| Order `AWAITING_PAYMENT` | Payment Deadline +5m, every 5m | authoritative unpaid時のみexpiry/release |
| Order `REVIEW_REQUIRED` | every 15m, 2h boundary | authority一意なら上流許可transition |
| Stripe Webhook `FAILED_RETRYABLE` | every 1m | same event reprocess; 30m/6 attemptsでReview |
| Stripe Webhook `REVIEW_REQUIRED` | every 15m | authority一意時だけrepair |
| Refund `REQUESTED/PENDING` | every 2m; first 30m | provider state sync |
| Refund later phase | 30m..6h every 30m | 6hでautomatic lookup停止 |
| Confirmed Order entitlement completeness | every 5m | auto entitlement creation禁止、Case |
| Ticket / Check-in consistency | every 10m | mismatchはCase |
| Karaoke Hold expired | every 1m | unpaid certainty時だけrelease/expire |
| Reservation / Karaoke Ticket | every 10m | mismatchはCase |
| Goods Allocation / counter | every 10m | terminal HELD releaseのみ |
| Goods Handoff consistency | every 10m | already-completed convergenceのみ |
| Missing Notification Request | every 5m | deterministic補完のみ |
| Email `UNKNOWN_RESULT` | worker eligibility 15s + retry phase | same-key reconcile |
| Expired Email claim | every 30s | provider call有無でREADY/UNKNOWN_RESULT分岐 |
| Unmatched ZeptoMail webhook | every 10m, max 1h | correlation found時のみapply |
| QR key migration incomplete | every 10m | decrypt+rewrap可能rowのみ |

各reconciliation Testは`before state -> authority input -> action/no-op -> after state -> observability`をassertする。Consistency Reviewのdedupe / resolve / recurrenceも同じCase familyに含める。

## 52. Automatic repair

**TST-REC-001:** Automatic repairはcurrent authorityとInvariantから一意に決まる場合だけstate-changing repairを行う。

**TST-REC-002:** Automatic repairがBusiness stateを変更した場合、`RECOVERY_EXECUTION` Audit Event、`actor_type=SYSTEM_WORKER`、Recovery Execution ID、concrete `recovery_kind`、post-verification resultをassertする。

**TST-REC-003:** read-only reconciliation / no-opはAudit Eventを不要に量産せず、Application Log / Metric contractを満たす。

## 53. Manual recovery

現行Canonical APIで実行可能なmanual recoveryをTestする。

- full Refund request（`API-ADM-PAY-001`）
- QR token rotation（`API-ADM-TQR-001`）
- Karaoke Normal Cancellation（`API-ADM-KRK-007`）
- Notification retry / cancel（`API-ADM-EML-004` / `API-ADM-EML-005`）
- Goods Inventory Adjustment（`API-ADM-GDS-005`、fixed reason code `ADMINISTRATIVE_CAPACITY_ADJUSTMENT`）
- Checkout Attempt result reconcile（`API-ADM-REC-003`）
- Payment Confirmation reconcile（`API-ADM-REC-004`）
- Refund result reconcile（`API-ADM-REC-005`）
- Notification unknown result reconcile（`API-ADM-REC-006`）
- Consistency Review post-verification resolve（`API-ADM-REC-007`）
- Consistency Review read / operator decision support
- emergency Administrator bootstrap/recoveryはinfrastructure-controlled runbook boundary

**TST-REC-004:** `API-ADM-REC-003〜007` の各commandは、required capability allow / deny、operation-specific current-state precondition、same Business Cause / Provider key、15秒deadline、unknown resultをsuccessにしないこと、conflict / response lossでblind再送しないこと、post-verification、Audit Event（exact Operation ID）correlation、secret / raw provider body / full Email非返却を必須Testとする。generic recovery / arbitrary state inputのTestを追加しない。

## 54. Emergency last Administrator recovery

- normal APIでlast Administrator revokeを拒否。
- active Administrator=0のemergency pathはnormal role APIをbypassするgeneric SQLではなく、`SPEC-150` / `SPEC-160` / `SPEC-180`が定めるinfrastructure-controlled recovery boundaryとしてTestする。
- before/after active Administrator count。
- target Profile。
- infrastructure operator safe ref。
- `EMERGENCY_ADMIN_RECOVERY` Audit Event。
- raw DB superuser credentialをTest artifactへ出さない。

---

# Part XV — Audit / Observability Test

## 55. Structured Log

Structured log schema Testは最低限次をassertする。

Required common/conditional field manifest:

```text
timestamp
level
event_name
service
environment
deployment_ref
request_id
operation_id
operation_execution_id
actor_type
actor_ref
target_type
target_ref
result
failure_class
error_code
duration_ms
attempt_number
is_retry
business_cause_ref
transport_idempotency_fp
provider
provider_event_ref
provider_object_ref
provider_idempotency_fp
consistency_review_ref
recovery_execution_id
query_name
http_method
http_route
http_status
schema_version
```

- required / conditional nullabilityが`SPEC-160`のfield contractと一致する
- UTC millisecond timestamp
- allowed level
- canonical event naming
- service / environment
- `request_id`
- Operation ID / Operation Execution ID
- actor / target safe refs
- failure class / reason code
- provider correlation allowlist
- no automatic request/response body dump
- no SQL / bind dump
- sanitized stack trace
- no raw Email / QR / token / Secret

**TST-OBS-001:** Log schemaに未allowlist fieldを渡した場合はdropまたはvalidation failureとし、arbitrary object spreadでserializeしない。

Stripe Webhookのevent（`SPEC-160` §30.2 `OBS-WHK-006`〜`008`、`UCR-160-009`）は次をassertする。

- `OBS-WHK-007` の3つの表の各行で（2行に当たる場合は上の行の値になることを含む）、出力するevent、件数、`level`・`result`・`failure_class`・`error_code`、`webhook_processing_result`、`webhook_duplicate` が一致する
- event固有の項目を他のevent（`webhook.stripe.rejection_aggregate` を含む）で出力しようとすると拒否し、`webhook_event_type` は購読しないtypeを `UNSUBSCRIBED` とする
- `is_retry` は、手順9の引き継ぎと手順10の再処理のそれぞれで、`signature_verified` が `false`、`received`・`processing_completed` と、出る場合の `correlation_failed` が `true` になる。初回、`duplicate`（手順7・8、手順9の0行）、引き継ぎに失敗した、そのCOMMITの成否が不明、または引き継ぎが終わる前にhard deadlineに達した `processing_completed` では `false` になる
- 金額・通貨の4項目は、Stripeの照会の結果から `SESSION_AMOUNT_MISMATCH`・`SESSION_CURRENCY_MISMATCH` を判定したrequestの `processing_completed` に、結果を問わず出る。Reviewのcommitを確認できた場合、hard deadlineで応答した後にReviewがcommitした場合、そのCOMMITの成否が不明の場合、条件付き更新が0行の場合、`FAILED_RETRYABLE` の場合のそれぞれで確かめる。判定していないrequestと他のeventでは出ない
- 金額・通貨の違うSessionで、判定を始める時点がsoft budgetを過ぎた場合は、不一致を判定しない。次の遅れのそれぞれを、処理がhard deadlineの応答の前に再開する場合と後に再開する場合で再現する: (a) 照会の結果が遅れて届く。(b) 照会の結果をsoft budgetまでに得た後、判定を始めるまでの処理が遅れる。(c) lockなしのPayment Binding・Order・Checkout Attemptの読取りが遅れる（読取りを照会の前に行う実装でも後に行う実装でも）。どの場合も、業務のtransactionを始めず、Reviewをcommitせず、`processing_completed` に4項目を出さず、Receiptを更新できれば `FAILED_RETRYABLE` とする。同じEventの再送で、soft budgetまでに判定を始め、4項目を出す
- soft budgetまでに判定した後に、業務のtransactionの開始の前または途中でsoft budgetまたはhard deadlineを過ぎた場合は、`processing_completed` に4項目を出す
- raw body、署名、Secret、URL、metadataの値、顧客の氏名・Email・住所・カード情報が出ない
- `correlation_failed` の対象（`PAYMENT_BINDING_UNRESOLVED`・`REFUND_RECORD_UNRESOLVED`・`SESSION_CORRELATION_MISMATCH`）では、hard deadlineで応答した後に `REVIEW_REQUIRED` がcommitした場合と、そのCOMMITの成否が不明でその後も確かめられない場合も、`correlation_failed` が1件出る。成立していなかったと確かめて `FAILED_RETRYABLE` を保存した場合は出ない
- lockの前に `SESSION_CORRELATION_MISMATCH` を判定した後、Review記録のtransactionのlockの前にPayment Bindingが非activeになった場合は、`condition` が `BINDING_NOT_ACTIVE` のReviewを記録し、`correlation_failed` が出ない（commitを確認した場合と、COMMITの成否が不明の場合）
- それ以外の理由で `REVIEW_REQUIRED` になる場合（`SESSION_AMOUNT_MISMATCH`・`SESSION_CURRENCY_MISMATCH`・`BINDING_NOT_ACTIVE` など）と、Payment Bindingのない `checkout.session.expired`（`IGNORED`）では、どの時点でcommitしても `correlation_failed` が出ない
- 手順6の読取り、または手順9の条件付き更新が、hard deadlineの応答の後に終わって重複（手順7・8、手順9の0行）と分かった場合は、`processing_completed` が1件だけで `duplicate` が出ず、業務処理を始めず、metricは `unavailable` の1回だけになる
- hard deadlineの時点でDBの処理（COMMITの応答を待つ間を含む）が終わっていない場合は、`OBS-WHK-007` の表の3行目の値と `unavailable`、その前にCOMMITの成否が不明のまま処理が終わった場合は、1行目の値と `unknown_result` になる
- metricの `result` labelが `OBS-WHK-008` の集合の値だけで、1つのrequestを1回だけ数え、手順6へ進まずに応答したrequest（`signature_rejected`・`event_rejected` を除く）を数えない
- signatureの欠落・不正とtolerance外は `signature_rejected`、signature検証の成功の後の拒否（`livemode` の不一致、形の不備など）は `event_rejected` に数え、`event_rejected` が5分に50件以上でも `OBS-ALT-027` が発報しない

## 56. Correlation

- `request_id`はHTTP chainで一致するがBusiness authorityではない。
- Transport / Stripe Idempotency KeyとZeptoMail Provider Correlation Keyはrawでlogしない。
- HMAC-SHA-256 domain separation。
- first 16 bytes truncation。
- lowercase 32 hex。
- Production/nonproduction別 `OBS_CORRELATION_HMAC_KEY`。
- key version違いをraw input保存で跨がない。

**TST-OBS-002:** raw idempotency keyをlog captureへ含め、全sink outputから不存在をassertするnegative Testを持つ。

## 57. Audit Event

`app.audit_events`について:

- append-only
- runtime UPDATE / DELETE禁止
- 100% unsampled
- actor/role/capability/operation/target
- request / execution / Business Cause correlation
- before/after allowlist
- full row JSON禁止
- manual recovery
- automatic state-changing recovery
- emergency Administrator recovery
- concrete `recovery.exception.execute` recovery kind

**TST-OBS-003:** required local high-risk mutationでAudit insert failure -> Business mutation rollback。

**TST-OBS-004:** Provider call後のAudit/result persistence failure -> new Provider call/keyなし、Unknown/reconciliationへ移行。

**TST-OBS-005:** denied privileged operationはDB available時にsafe Audit Eventを残し、DB unavailable時もoperation自体はFail Closedする。

## 58. Metric / cardinality

Canonical metric name / type / labelsをschema testする。

- `r39x_` prefix
- Counter `_total`
- duration Histogram `_seconds`
- Gauge current/age semantics
- routeはroute template
- operation / queryはsource-controlled registry
- forbidden high-cardinality labelsを拒否
- Gauge source query failureをzeroへ偽装しない

Forbidden label negative Testは少なくとも次を入力する。

```text
request_id
operation_execution_id
order_ref
ticket_ref
reservation_ref
profile/auth subject
email
provider IDs
idempotency key/fingerprint
raw error
raw URL
raw QR
consistency_review_ref
recovery_execution_id
```

**TST-OBS-006:** Metric label validatorがforbidden labelを受けた場合gating Testをfailし、silent label emissionを許さない。

## 59. Alert evaluation

`OBS-ALT-001〜037` および `OBS-ALT-041〜042` の全ruleをsynthetic time series / event sequenceでtable-driven Testする。次の表はTest oracleとして `SPEC-160` のCanonical条件をmirrorするものであり、値のCanonical Ownerは `SPEC-160` のままである。

| Alert | Synthetic oracle | Window / minimum | Severity |
|---|---|---|---|
| `OBS-ALT-001` | HTTP 5xx rate >= 5% | 10m, >=100 requests | HIGH |
| `OBS-ALT-002` | HTTP 5xx rate >= 20% | 5m, >=50 requests | CRITICAL |
| `OBS-ALT-003` | DB unavailable + pool acquire failure >=3 | 2m | CRITICAL |
| `OBS-ALT-004` | transaction retry exhausted >=5 | 10m | HIGH |
| `OBS-ALT-005` | Auth/JWKS availability failures >=5 | 5m | HIGH |
| `OBS-ALT-006` | Stripe temporary/unknown rate >=20% | 5m, >=10 calls | HIGH |
| `OBS-ALT-007` | oldest Payment/Checkout unknown >10m | 2 consecutive 1m | HIGH |
| `OBS-ALT-008` | oldest Checkout unknown >=30m | 1 evaluation | CRITICAL |
| `OBS-ALT-009` | oldest Refund unknown >30m | 2 consecutive 5m | HIGH |
| `OBS-ALT-010` | Refund unresolved >=6h | 1 evaluation | CRITICAL |
| `OBS-ALT-011` | verified Stripe webhook failed-retryable >=5 | 5m | HIGH |
| `OBS-ALT-012` | verified Stripe/ZeptoMail webhook enters consistency review | 1 event | HIGH |
| `OBS-ALT-013` | QR key/decrypt/digest failure | 1 event | CRITICAL |
| `OBS-ALT-014` | Production not Ready due security config | 1 readiness evaluation | CRITICAL |
| `OBS-ALT-015` | Ticket/Check-in consistency failure | 1 event; 3/10m escalates | HIGH -> CRITICAL |
| `OBS-ALT-016` | stuck/payment-uncertain Karaoke Hold >=1 continuously | 10m after stuck predicate true | HIGH |
| `OBS-ALT-017` | same Karaoke reconciliation fails 3 consecutive runs | `max(3 × cadence,10m)` | HIGH |
| `OBS-ALT-018` | unresolved Goods inventory inconsistency >=1 | continuous 5m | HIGH |
| `OBS-ALT-019` | Email claim expiry >=5 | 10m | HIGH |
| `OBS-ALT-020` | oldest Email unknown >1h | 2 consecutive 5m | HIGH |
| `OBS-ALT-021` | oldest Email unknown >=21h | 1 evaluation | CRITICAL |
| `OBS-ALT-022` | missing Notification Request >=1 | continuous 10m | HIGH |
| `OBS-ALT-023` | oldest unresolved Review >2h | continuous 10m | HIGH |
| `OBS-ALT-024` | oldest unresolved Review >6h | 1 evaluation | CRITICAL |
| `OBS-ALT-025` | reconciliation last success age > `max(3 × cadence,5m)` | 2 consecutive 1m | HIGH |
| `OBS-ALT-026` | same recovery kind failure >=3 | 30m | HIGH |
| `OBS-ALT-027` | webhook signature rejected（`event_rejected` を含めない） >=50 | 5m | HIGH Security |
| `OBS-ALT-028` | auth failure >=100 | 5m | MEDIUM Security |
| `OBS-ALT-029` | authorization denial >=25 | 5m | MEDIUM Security |
| `OBS-ALT-030` | CSRF rejection >=20 | 5m | HIGH Security |
| `OBS-ALT-031` | HTTP 429 >=100 OR >=20% | 5m; rate branch >=100 requests | MEDIUM Security |
| `OBS-ALT-032` | invalid/wrong-purpose/revoked QR >=20 | 5m | MEDIUM Security |
| `OBS-ALT-033` | privileged Admin/Staff denial >=10 | 10m | HIGH Security |
| `OBS-ALT-034` | last Administrator protection activation >=1 | 1 event | MEDIUM Security |
| `OBS-ALT-035` | required Audit insert failure | 1 event | CRITICAL |
| `OBS-ALT-036` | log/metric export failures >=10 | 10m | MEDIUM |
| `OBS-ALT-037` | alert delivery failure >=1 | 1 event | HIGH |
| `OBS-ALT-041` | rate limit store unavailable decisions >=1（最低request件数なし） | 1m | HIGH Security |
| `OBS-ALT-042` | `r39x_rate_limit_store_ready` がいずれか1 instanceで0（request量に依存しない独立probe。全instanceの欠測も0） | 2 consecutive 1m evaluations | CRITICAL Security |

各Alert Testは次を含む。

- threshold未満 -> closed
- threshold exact / above
- evaluation window
- minimum count
- consecutive evaluation requirement
- dedupe key
- open notification 1回
- cooldown
- resolve after one full false window
- severity escalation bypass 1回
- `OBS-ALT-041` / `OBS-ALT-042`（`OBS-ALT-043`）: 毎分1〜4件のrequestが全件 `store_unavailable`（`503`）の入力でも `OBS-ALT-041` が1回通知され、request件数が0件でも `r39x_rate_limit_store_ready` が2回連続の1分評価で0なら `OBS-ALT-042` が通知される。2つのAPI instanceのうち片方だけが0（もう片方は1）でも通知される。probeが停止したinstanceは90秒後に0になり、全instanceのsampleが欠測した場合も通知される。`OBS-ALT-014`（security config不備）はstore到達不能で発火しない。1件ごとのrequestでは通知が重複しない（dedupe / cooldown）
- staging/testがProduction pageしない

Cooldown:

```text
CRITICAL unresolved repeat <= 1 / 60 minutes
HIGH unresolved repeat <= 1 / 4 hours
MEDIUM automatic repeat = none
```

`OBS-ALT-038`に従い、normal `CONFLICT_LOSER`、verified duplicate webhook、idempotent already-completed、ordinary single invalid QRは単独pageしない。

**TST-OBS-007:** `OBS-ALT-037` Alert delivery failureはprimary alert delivery経路とは独立したhealth pathで検知可能であることを`SPEC-180` deployment integration Testへ引き渡す。

## 60. Sampling / retention / environment

Sampling Test:

- Audit / ERROR / WARN / UNKNOWN / CONSISTENCY / SECURITY / Review / recovery / high-risk mutationはdropされない。
- normal successful high-volume read INFOは`request_id`由来SHA-256 deterministic 5%。
- HTTP metric countは100%。
- Production DEBUG default disabled。
- emergency DEBUGは最大60分 / 10% sampling / redaction維持。

Retention configuration TestはInfrastructure configを検査する。

```text
INFO 30d
DEBUG 7d
WARN/ERROR 90d
Security 180d
Audit 730d
Metrics 400d
Alert/incident metadata 730d
temporary support copy <=7d
```

Environment values:

```text
production
staging
development
test
```

**TST-OBS-008:** Productionとnonproductionのlog dataset、metric/alert dimension、Audit data、Provider identifier、correlation HMAC key、Security Event datasetが分離されることを`SPEC-180` integration gateへ接続する。

---

# Part XVI — Concurrency / Race Test

## 61. Concurrency harness

Concurrency Testは逐次loopではなく、複数独立DB connection / requestを**barrierで同時release**する。

Canonical harness:

```text
prepare N participants
open independent connections/HTTP clients
wait at Barrier A
release simultaneously
optionally pause winner at Fault Point / lock point
collect all outcomes
query authoritative DB state with fresh connection
assert winner count, loser class, final rows, side-effect call count
```

Default participant counts:

- binary race: `N=2`
- hot contention: `N=8`
- worker claim: `N=8`

Critical concurrency Testはbinary raceを毎CI run、hot contentionをnightly / pre-release gatingでも実行する。`SPEC-180`がpipeline cadenceへ接続する。

**TST-CON-001:** Concurrency Testはsleep timingだけに依存せずbarrier / lock hookでrace windowを決定論的に作る。

**TST-CON-002:** loserが正常競合であるcaseは`CONFLICT_LOSER`またはexisting resultへ分類し、500 expectationにしない。

## 62. Mandatory concurrency cases

| Test Case | Concurrent target | Winner / loser assertion | Final convergence |
|---|---|---|---|
| `TC-CON-ENTRY-001` | same Entry capacity last unit | capacity内winnerのみ | held+committed<=capacity |
| `TC-CON-ORDER-CFM-001` | same Order confirmation | 1 logical confirmation | 1 entitlement set / `CONFIRMED` |
| `TC-CON-CHECKOUT-001` | same Checkout activation | 1 active binding。Provider call中（起点から60秒以内の `PENDING`）のAttemptを見た要求はProviderを呼ばない | same Checkout/business cause |
| `TC-CON-KRK-HOLD-001` | same Karaoke Slot Hold | 1 Hold winner | Slot `HELD`, 1 active Hold |
| `TC-CON-KRK-GEN-001` | overlapping Slot generation | exact reuse or one conflict loser | no overlap |
| `TC-CON-ENTRY-CHK-001` | same Entry Ticket check-in | 1 consume | 1 immutable Check-in |
| `TC-CON-KRK-CHK-001` | same Karaoke Ticket check-in | 1 consume | 1 immutable Check-in |
| `TC-CON-GDS-ALLOC-001` | same Goods last inventory | inventory within bounds | no negative available |
| `TC-CON-GDS-HANDOFF-001` | same Goods Handoff | 1 completion | `COMPLETED` once |
| `TC-CON-ROLE-CREATE-001` | same Role Assignment create | 1 active row | partial unique convergence |
| `TC-CON-ROLE-REVOKE-001` | last Administrator concurrent revoke | revoke set cannot reach 0 | >=1 active Administrator |
| `TC-CON-EML-CLAIM-001` | same Email Job claim | 1 claimant | other workers skip |
| `TC-CON-EML-RETRY-001` | same Notification retry | one effective retry scheduling | no duplicate provider cause |
| `TC-CON-REVIEW-001` | same Consistency Review cause | one unresolved Case | dedupe |
| `TC-CON-AUDIT-001` | same high-risk logical operation | one business effect | matching required Audit evidence |

**TST-CON-003:** 各CaseはDB final stateに加えProvider call count、Audit Event count、Business Cause、constraint loserをassertする。

---

# Part XVII — Idempotency Test

## 63. Layer separation

| Layer | Authority / key | Core test |
|---|---|---|
| HTTP Transport | `Idempotency-Key` + Principal + Operation + request fingerprint | same/same replay、same/different conflict |
| Domain Business Cause | domain-specific persisted relation | Transport key変更でもduplicate Domain effectなし |
| Stripe Provider | canonical Stripe idempotency key | response loss後same key |
| ZeptoMail Provider | Delivery Attempt Provider Correlation Key（`client_reference`） | unknown後に再送せず照合で収束 |
| Webhook | verified Provider Event ID | duplicate delivery no duplicate effect |
| Ticket | Ticket consume-once + Check-in unique relation | parallel/replay one consume |
| Goods Handoff | Handoff state / unique relation | parallel completion one effect |
| Notification | deterministic Business Cause Key | duplicate source event one request |
| Consistency Review | canonical dedupe cause/relation | same inconsistency one unresolved Case |

**TST-IDM-002:** `request_id`を変えたduplicate requestでもIdempotencyが破れないことをexplicit Testする。

**TST-IDM-003:** Transport Idempotency recordをfaultで失わせてもcritical Domain duplicateをDB constraint / Business Causeで防ぐTestを持つ（具体的なCaseは §28.1 `TST-IDM-008`）。

---

# Part XVIII — Required System Invariant Tests

## 64. INV-010-01〜10

| Invariant | Positive | Negative | Concurrency | Failure injection | Primary levels |
|---|---|---|---|---|---|
| `INV-010-01` 購入情報を失わない | Order `PREPARED` persists before Checkout | external call before Order不可 | same purchase cause convergence | DB/provider response loss | Integration, DB, API, E2E |
| `INV-010-02` Order二重確定防止 | one confirmation | duplicate webhook/replay no second confirm | same Order N=8 | confirmation mid-txn / commit ack loss | DB, Integration, API |
| `INV-010-03` Ticket二重発行防止 | correct quantity issuance | replay no extra Ticket | parallel confirmation | fault after partial entitlement attempt | DB, Integration |
| `INV-010-04` Karaoke二重販売防止 | nonoverlap slots/one Hold | overlap rejected | same Slot / generation race | commit loss / payment unknown | DB, Integration, API |
| `INV-010-05` QR二重利用防止 | one check-in | USED/revoked/wrong purpose denied | same Ticket N=8 | response loss / Audit insert failure | DB, API, E2E |
| `INV-010-06` Email失敗で購入Rollbackしない | confirmation + Notification | ZeptoMail fail keeps purchase | duplicate Notification cause | 429/5xx/timeout | Integration, Reliability |
| `INV-010-07` Payment確定とEntitlement atomic | `CONFIRMED` + full effects | partial effect impossible | same confirmation | mid-txn rollback / commit unknown | DB, Integration |
| `INV-010-08` Ownership/Authorization server-side | owner/current capability allowed | IDOR/role escalation denied | role revoke during retry | Auth/DB security dependency failure | API, Security, E2E |
| `INV-010-09` Client金額非Authority | server snapshot amount | tampered client amount ignored/rejected | concurrent config/purchase current-state rule | DB/provider boundary fault | Unit, Integration, API |
| `INV-010-10` 外部retry/replay耐性 | same cause resumes | new duplicate side effect禁止 | webhook/request/worker race | Provider/DB unknown result | Integration, Reliability, API |

### 64.1 Minimum named cases

```text
TC-INV-010-01-001 ORDER_BEFORE_PROVIDER
TC-INV-010-01-002 CHECKOUT_RESPONSE_LOSS_ORDER_PRESERVED
TC-INV-010-02-001 DUPLICATE_WEBHOOK_ONE_CONFIRMATION
TC-INV-010-02-002 PARALLEL_CONFIRMATION_ONE_WINNER
TC-INV-010-03-001 DUPLICATE_CONFIRMATION_NO_EXTRA_TICKET
TC-INV-010-04-001 KARAOKE_GIST_OVERLAP_REJECT
TC-INV-010-04-002 PARALLEL_HOLD_ONE_WINNER
TC-INV-010-05-001 PARALLEL_CHECKIN_ONE_CONSUME
TC-INV-010-05-002 RESPONSE_LOSS_RESCAN_CONVERGES
TC-INV-010-06-001 EMAIL_PROVIDER_FAILURE_DOES_NOT_ROLLBACK_PURCHASE
TC-INV-010-07-001 CONFIRMATION_MID_TXN_ROLLBACK
TC-INV-010-07-002 COMMIT_ACK_LOSS_RECONCILES
TC-INV-010-08-001 OWNER_MISMATCH_DENIED
TC-INV-010-08-002 ROLE_REVOKED_BEFORE_RETRY_DENIED
TC-INV-010-09-001 TAMPERED_AMOUNT_NOT_AUTHORITY
TC-INV-010-10-001 STRIPE_UNKNOWN_SAME_KEY_RECONCILES
TC-INV-010-10-002 EMAIL_UNKNOWN_RECONCILES_WITHOUT_RESEND
```

**TST-TRC-003:** 上記Invariant Caseは削除・skip・quarantineしてmerge/deploy gateを通してはならない。

---

# Part XIX — E2E Test

## 65. Browser isolation

E2EはPlaywright-compatible browser automation contractを使用し、production相当React SPA build + Hono API + isolated PostgreSQLを起動する。

- E2E workerごとに独立synthetic User / Role / Order / Slot namespace。
- Browser storage state共有禁止。
- raw QRをtraceへ保存しない。
- screenshot / video / traceはredaction helper適用後のみartifact化。
- Provider boundaryはcontrolled simulatorを標準とする。

**TST-E2E-001:** Stripe hosted pageやEmail mailboxを常時external network越しに自動操作することを標準E2E suiteにしない。

**TST-E2E-003:** `SPEC-050 §31` のPage Acceptance各項目は、E2E Test Caseへ追跡できなければならない。Test CaseのIDは `TST-UNT-004` と同じ規則でPage IDを使用してよい。

**TST-E2E-004:** `DEV-WEB-010〜013` のUI mockを対象にしたbrowser suite（UI mock suite）は、`SPEC-050` の画面表示・導線・Accessibility確認を目的とする補助suiteである。UI mock suiteは本書 §7 のG8（production相当のWeb + Hono API + Business Database）の代替にならず、G8を実行したと報告してはならない。UI mock suiteのTest Caseはmanifestで `critical: false` とし、`api_operation_ids` と `db_constraint_names` を空にし、API / DB / Providerのcoverageへ算入しない。Test runnerのretryは0とする。

## 66. Mandatory journeys

Unmounted Operationを前提とするjourneyの扱いは `TST-COV-005` による。

- signup/login gate
- email verification gate state
- Entry purchase start -> controlled Stripe boundary -> pending -> confirmed
- Browser return but payment pending
- Mypage Order / entitlement
- Entry Ticket / QR display
- Karaoke schedule -> Hold -> purchase -> Reservation / Ticket
- Goods purchase -> Handoff state
- Admin high-risk existing operation
- Staff Entry Check-in
- Staff Karaoke Check-in
- Staff Goods Handoff
- error / temporary failure / conflict / review states
- ownership direct URL attempt
- role revoke after page load then mutation deny

**TST-E2E-002:** E2E成功だけでDB unique / Provider idempotency / Alert thresholdを保証済みとしない。

---

# Part XX — Test Runner / Parallelism / Flaky Policy

## 67. Test execution groups

Canonical groups:

```text
G1 unit
G2 db-migration
G3 db-integration
G4 api
G5 security
G6 reliability-recovery
G7 observability
G8 e2e
G9 provider-contract-smoke
G10 hot-concurrency
```

Merge gate:

```text
G1..G8 required
```

Pre-release staging gate:

```text
G1..G8 + G10 required
G9 required when provider test credentials are available in the protected CI environment
```

Provider credential unavailable状態をProduction credentialで代替してはならない。`SPEC-180`はG9のcredential provisioningとfailure policyを明示する。

## 68. Parallelism

Default process parallelism:

```text
unit/api-pure: min(8, max(2, CPU_COUNT))
integration/db worker databases: min(4, max(1, floor(CPU_COUNT/2)))
e2e browsers: max 4
provider-contract: max 2
db-migration: 1
```

Critical race Test自身は独立connectionでN=2 / N=8を内部並行させるが、同じephemeral databaseを使うrace Case同士はserial実行する。

**TST-GEN-007:** CI machine差でparticipant count / seed / expected winner数を変えない。

## 69. Test runner retry

Canonical policy:

- Local default runner retry: **0**。
- CI gating runner retry: **0**。
- Critical Test retry: **0** always。
- failed Testのdiagnostic rerun: original job failure確定後に**非gatingで最大1回**実行してよい。
- diagnostic rerun passでもoriginal failureをpassへ上書きしない。

**TST-FLK-001:** Security / concurrency / payment / recovery / audit Testはrerun成功だけで合格扱いにしない。

## 70. Flaky classification / quarantine

Flaky認定条件:

1. 同一commit、同一fixture、同一seedで再現性なく結果が変動。
2. Productの仕様上許容されたnon-deterministic winner差ではない。
3. external Provider smoke outageだけをapplication flakeと分類しない。

Quarantine:

- Critical Test: **禁止**。
- Non-critical Test: issue ID、owner、root-cause note、expiryを必須として最大**3 calendar days**。
- expiry到達時は自動的にgating failureへ戻す。
- quarantine中もdaily diagnostic runを継続する。

**TST-FLK-002:** flaky修復期限を延長する場合は新しいevidenceとowner approvalが必要で、無期限skip labelを禁止する。

## 71. Concurrency seed

- pseudo-random schedulingを使うstress variantには64-bit seedを明示する。
- CI default seedはcommit SHAから安定導出する。
- failure artifactへseedを記録する。
- fixed regression seedを追加可能。
- logical correctnessをrandom schedulerだけへ依存せず、barrier-based deterministic Caseを必ず持つ。

---

# Part XXI — Failure Artifact / Redaction

## 72. Failure artifact

Failure時に保存してよいもの:

- Test Case ID
- source location
- deterministic seed
- Test Clock instant
- request_id / operation_execution_idのsynthetic values
- Public Reference synthetic values
- safe error code / failure class
- sanitized stack trace
- DB constraint name / SQLSTATE（SQL bind値なし）
- provider simulator scenario name / safe provider test ref
- redacted structured log
- screenshot / trace after redaction

保存禁止:

```text
Production data
Production secret
Authorization/Cookie
access/refresh token
raw QR
raw Email
full provider request/response body
DB connection string
SQL bind values containing PII/secret
```

**TST-FLK-003:** Test assertion libraryのobject diffがsecret fieldを自動展開しないよう、sensitive wrapper / custom serializerを使用する。

---

# Part XXII — Coverage Policy

## 73. Code coverage threshold

Gating threshold:

| Scope | Statement | Branch | Function |
|---|---:|---:|---:|
| repository-wide testable TypeScript | **90%** | **85%** | **90%** |
| critical packages | **95%** | **92%** | **95%** |

Critical packagesには少なくとも次を含む。

```text
authentication / authorization
order / payment / refund
ticket / QR / check-in
karaoke hold / confirmation
goods allocation / handoff
notification / email provider
idempotency
reliability / retry / reconciliation / recovery
observability / audit / redaction
```

Generated type declarations、migration SQL、pure config manifestはline coverage denominatorから除外してよいが、それぞれ専用contract/migration/config Testを必要とする。

**TST-COV-001:** 100% line coverageを目的化してInvariant Testを削除しない。

## 74. Semantic coverage

次はpercentageではなく**100% manifest coverage**を要求する。

- `INV-010-01〜10`: 各1件以上Critical Test、§64のminimum case全部。
- Current Canonical `DI-030-*` 全件（`DI-030-013`を含む）: 各1件以上。番号範囲を上限にしない。
- critical `BR-*`: state/invariant groupごとにpositive + negative。
- Current API Operation ID: `mounted_operation_ids` に含まれるOperation IDは100% contract case、含まれないOperation IDは `ACC-GEN-029` の404 / 405 case（`TST-COV-004`）。
- API mutation: 100% auth + validation + current-state test。
- critical API mutation: 100% idempotency / response-loss test。
- SPEC-100 critical named constraints: 100% real PostgreSQL Test。
- concurrency-sensitive operation: 100% explicit parallel Test。
- `SEC-*`: executable/configurable controlを100% Test manifestへmap。
- `REL-*`: executable retry/timeout/recovery ruleを100% Test manifestへmap。
- `OBS-*`: required event/schema/metric/alert/audit/sampling ruleを100% manifestへmap。
- `OBS-ALT-001〜037`, `OBS-ALT-041〜042`: 100% synthetic evaluator Test。

**TST-COV-002:** Upstream ruleが「documentation-only / external fact」等で直接executeできない場合もmanifestから除外せず、`verification_method=document_review|config_validation|provider_contract`を明示する。

**TST-COV-003:** Current DI集合はSPEC-030本文のInvariant定義から取得し、test manifest／Acceptanceとのjoinに欠落があれば不合格とする。新DI追加時も既存の固定番号範囲を根拠に除外しない。`DI-030-013` は `TC-API-004-001〜004` のreal PostgreSQL／Fault／並行性Evidenceで直接証明する。実装未完了や未実行をPassに変換しない。

**TST-COV-004:** Operation単位の網羅では、Unmounted Operationのcontract caseを `ACC-GEN-029` の404 / 405 caseに置き換える。置き換えには `ACC-GEN-029` のEvidenceがあればよく、`ACC-GEN-030` のEvidenceは要らない。mountしたOperationの分岐を分母から外せるのは、`SPEC-200` `ACC-GEN-031` (a) が認める到達できない分岐だけである。その場合も、既存のfail-closedの規則のcaseと、`INV-010-*` の§64.1の最小Test Caseは外さない（`TST-TRC-003`）。

**TST-COV-005:** §27.1、§27.2、§66、§77 のUnmounted Operationを前提とする必須case（Operation familyのTest assertion、Mandatory journey、§77の項目）は、Release Manifestの `mounted_operation_ids` と、`SPEC-200` `ACC-GEN-030` で `NOT_APPLICABLE` とした条項によってreleaseごとに選択する。必須caseから外せるのは、`ACC-GEN-030` の (1)〜(4) のEvidenceがある条項のcaseだけである。外したcaseと外した条項は、Acceptance Manifestに条項ごとに記録する。Unmounted Operationそのもののcaseは `ACC-GEN-029` の404 / 405 caseに置き換える。外していないrequired caseは、G4 / G8 gateの要求として維持する。`INV-010-*` の§64.1の最小Test Caseと、既存のfail-closedの規則のcaseは外さない（`TST-TRC-003`）。

---

# Part XXIII — Traceability

## 75. Traceability matrix

| Test group | Upstream Rule IDs | Primary Test level |
|---|---|---|
| System invariants | `INV-010-01〜10` | Integration, DB, API, E2E |
| Functional behavior | `FR-*` | API, Integration, E2E |
| Domain model | `BR-*`, `DI-030-*` | Unit, Integration, DB |
| User flow | `UF-*` | E2E, API |
| Page / Route | `PG-*` | E2E, Security |
| Authentication / Authorization | `AR-*` | Unit, API, Security, DB concurrency |
| Payment / Refund | `PAY-*` | Integration, API, Reliability, DB |
| Ticket / QR / Check-in | `TQR-*` | Unit, Integration, API, DB, E2E |
| Karaoke | `KRK-*` | Unit, Integration, DB, API, E2E |
| Database | `DB-*` | DB, Migration, Integration |
| API | `API-*` | API, Security |
| Email / Notification | `EML-*` | Unit, Integration, Reliability, API |
| Admin / Staff | `ADM-*`, `STF-*`, `OPS-*` | E2E, API, Security |
| Security | `SEC-*` | Unit, API, Security, Config validation |
| Reliability | `REL-*` | Reliability, Integration, DB, Recovery |
| Observability / Audit | `OBS-*` | Unit, Integration, DB, Observability |

## 76. Traceability manifest

`tests/traceability/test-manifest.json` はCIで検査可能なcanonical indexとし、次を満たす。

- duplicate Test Case IDなし。
- unknown upstream IDなし。
- current spec versionに存在しないUCR-only IDをactive featureとして登録しない。
- every `INV-010-*` has Critical Test。
- every current API Operation ID has API Test。
- every `OBS-ALT-*` has synthetic Test。
- every critical DB constraint name has DB Test。
- skipped/quarantined Critical Testが0。

**TST-TRC-004:** Test sourceのコメントだけをTraceability source of truthにしない。manifestとtest runtime resultをjoin可能にする。

---

# Part XXIV — Acceptance Criteria

## 77. SPEC-170 acceptance

SPEC-170に準拠したTest implementationは、少なくとも次をすべて満たさなければならない。Unmounted Operationを前提とする項目の扱いは `TST-COV-005` による。

1. `INV-010-01〜10`全てがCritical Testへtraceされる。
2. Current Canonical `DI-030-*` 全件がTest manifestとAcceptanceへtraceされ、§27.2の複合Order／Logo／Profile／eligibility／通知Caseも個別に接続される。
3. 全current critical API mutationにauthorization / validation / idempotencyまたはdomain consume-once Testがある。
4. Current API Operation IDを持つ全operationにcontract Testがある。
5. SPEC-100 critical constraintを実PostgreSQLでTestする。
6. `READ COMMITTED`, `FOR UPDATE`, advisory lock, `SKIP LOCKED`, rollbackを実DBでTestする。
7. `40001`, `40P01`, lock timeout（`55P03`）, statement timeout, pool acquisition timeoutを再現できる。
8. concurrency-sensitive operationをbarrier付きparallel harnessでTestする。
9. normal `CONFLICT_LOSER`をinternal errorとして扱わない。
10. Transport / Domain / Provider / Webhook / consume-once idempotencyを区別してTestする。
11. `request_id`をIdempotency Authorityにしない。
12. Stripe Checkout / Refund / ZeptoMail / DB COMMITの`UNKNOWN_RESULT`を再現できる。
13. unknown result中にnew Business Cause / Provider key / duplicate side effectがない。
14. retry exhausted / retry budget exhausted / nested retry禁止をTestする。
15. canonical reconciliation対象を再現できる。
16. Consistency Review dedupe / resolve / recurrenceをTestできる。
17. automatic repair / current manual recovery / emergency Admin recovery境界をTestできる。
18. `API-ADM-REC-003〜007` のcanonical Recovery commandをTestし、generic / non-canonical Recovery commandを発明していない。
19. Security Fail ClosedをAuth / Secret / QR key / webhook / CSRF / DB failureでTestできる。
20. Availability fallbackでSecurity Controlをskipしない。
21. Ticket / QR / Check-in single-useとparallel scanをTestする。
22. Karaoke 15+5、45分Hold、30分Payment Deadline、5分Safety Buffer、no resaleを上流値のままTestする。
23. Goods inventory / Handoff concurrencyとresponse lossをTestする。
24. Notification Business Cause / claim / SKIP LOCKED / 120秒lease / ZeptoMail unknown（再送なし）/ 22時間照合期限をTestする。
25. `app.audit_events` append-onlyをTestする。
26. high-risk local mutationとAudit Eventのsame-transaction atomicityをTestする。
27. Audit insert failureでBusiness mutationがrollbackする。
28. Provider side effect後Audit persistence failureでduplicate Provider callをしない。
29. raw QR / token / Secret / full Email / SQL bindをTest artifactへ不要に残さない。
30. metric cardinality allowlist / forbidden labelsをTestする。
31. Gauge query failureをzeroへ偽装しない。
32. `OBS-ALT-001〜037` および `OBS-ALT-041〜042` のthreshold / window / minimum / dedupe / cooldownをsynthetic inputでTestする。
33. critical observability classがsampling dropされない。
34. normal read INFOのdeterministic 5% samplingをTestする。
35. Production DEBUG default off / emergency 60分・10%をconfig Testできる。
36. retention値をInfrastructure config validationへ接続できる。
37. standard suiteがProduction Provider / Production Secret / Production dataへ依存しない。
38. Test runner retryでcritical failureを隠さない。
39. Critical Test quarantineが0である。
40. code coverage thresholdとsemantic coverageを両方満たす。
41. Test resultからupstream Rule IDへmachine-readableに追跡できる。
42. `UCR-130-001〜004/006` および `UCR-150-001〜002` のoperationをCanonicalとしてTestし、`UCR-130-005` のみ未反映として扱う。
43. `UCR-170-001` は `SPEC-110` のOperation ID付与により `INCORPORATED` であり、method / path fallbackをfeature coverageとして登録しない。
44. Test-only fault injection endpointをProductionへ公開していない。
45. E2EだけでDB / Provider / Security invariantを保証済みとしていない。
46. Entry / Karaoke sales management operation familyはcapability allow / deny、Zod body / query strict、capacity / period conflict、Idempotency / response loss、Audit correlationをTestする。
47. Staff / Admin Goods Handoff operation familyはcapability分離、PII最小化、no generic state input、current `PENDING` + `FULFILLABLE`、replay / conflict / response lossをTestする。
48. Authoritative admin read / filterはZod allowlist strict、canonical sort、`DRAFT|PUBLISHED|ARCHIVED` / current counter / Slot・Scope current state、public API代用不可をTestする。
49. `API-ADM-REC-003〜007` はoperation-specific precondition、same Business Cause / Provider key、unknown非成功、post-verification、Audit correlation、secret / raw provider body / full Email非返却をTestする。
50. 全canonical Operation IDにAPI contract Testがあり、UCR-only IDをactive featureとして登録しない。
51. `SPEC-050` が定める表示規則の純粋関数（`TST-UNT-004`）と、`SPEC-050 §31` のPage Acceptance（`TST-E2E-003`）がTest Caseへ追跡できる。
52. UI mock suiteが補助suiteとして扱われ、G8、API / DB / Providerのcoverageとして報告されていない（`TST-E2E-004`）。
53. rate limitのcounting（sliding window log）、atomic評価、TTL、keyの内容、memory満杯を実RedisでTestし、fake storeで代替していない（`TST-RLM-001〜002`）。
54. rate limit storeの障害（接続不能、timeout、memory満杯、script実行エラー、短絡）で `503 TEMPORARY_UNAVAILABLE` のFail Closedになり、unlimitedやprocess-local counterへ切り替わらない（`TST-RLM-003`）。
55. rate limitの評価順、対象外route、Authentication-failure guard（署名検証枠と同時検証slotを含む）、設定検証、Operation→class割当と段階3のresource参照、Client IP導出、観測をTestし、各Testが `TST-RLM-010` のgroupで実行される（`TST-RLM-004〜010`）。
56. 初期データの投入（Event、Entry Ticket Offering、Goods（Inventoryを含む）、Karaoke Sales Configuration、Exclusive Scope、Karaoke Slot）の作成、冪等（対象ごとに0件のときだけ作る。既存を上書きしない）、入力による保留と対象ごとの状態、失敗時のrollback、Audit、実値の非混入と権限を、実PostgreSQLでTestする（`TST-SEED-001〜006`）。

---

# Part XXV — Upstream Change Requests

## 78. UCR status inheritance

- `UCR-030-001`: `INCORPORATED`（`SPEC-030` §9.2のDisplay name well-formed要件、`SPEC-110` `API-AUTH-004`、本書 `TC-API-007-001`、`SPEC-200` `ACC-BIZ-029`）
- `UCR-030-002`: `INCORPORATED`（`SPEC-030` `BR-SAL-009`、`SPEC-110` `API-ADM-ENT-SALES-003`・`API-ADM-GDS-004`・`API-ADM-KRK-SALES-003`・`API-PUR-CART-001`、`SPEC-100` `DB-SEED-003`、本書 `TST-SEED-003` と `TST-RLM-004`（通貨混在のcartと段階3）のTest。管理APIとCartのTest Case IDは実装のWork Planが割り当てる）
- `UCR-030-005`: `INCORPORATED`（`SPEC-030` `BR-SAL-010`、`SPEC-100` `DB-SAL-003`・`DB-SEED-003`、`SPEC-110` §28・`API-ADM-ENT-SALES-003`・`API-ADM-GDS-004`・`API-ADM-KRK-SALES-003`、`SPEC-070` §8、本書 `TST-SEED-003`・`TST-DB-010` のTest。名称のCHECKはMigration Test（§22 の4）の対象。管理API・購入開始・Stripe Checkoutのアダプターの名称のTest Case IDは実装のWork Planが割り当てる）
- `UCR-030-006`: `INCORPORATED`（`SPEC-030` `BR-SAL-011`、`SPEC-100` `DB-MNY-003`・`DB-SEED-003`、`SPEC-110` §28・`API-ADM-ENT-SALES-003`・`API-ADM-GDS-004`・`API-ADM-KRK-SALES-003`、`SPEC-070` `PAY-ORD-007`・§8、`SPEC-050` §14A.1、`SPEC-140` `SEC-ABU-029`、本書 `TST-SEED-003`・`TST-DB-011`・§47.1の「購入不成立の要求が共有商品枠を消費しない」のTest。金額の上限のCHECKはMigration Test（§22 の4）の対象。管理APIの `unit_amount`、購入開始の単価（`500`）と合計（`422`）、Checkoutの入力の変換とStripe Checkoutのアダプターの境界値（99,999,999と100,000,000、合計の境界）のTest Case IDは実装のWork Planが割り当てる）
- `UCR-030-007`: `INCORPORATED`（`SPEC-030` `BR-ORD-021`、`SPEC-110` `API-PUR-CART-001` のEvent、`SPEC-050` §14A.1。Eventをまたぐcartの `422`（Currencyの `500` と §28 の名称・金額の上限より先に判定すること、存在しない参照と非公開のItemを比べず、非公開の参照を存在しない参照に置き換えても応答が変わらないこと（Currencyの判定でも同じ）、段階3のcounterの扱いを含む）のTest Case IDは、Cartの購入開始の実装のWork Planが割り当てる）
- `UCR-030-008`: `INCORPORATED`（`SPEC-030` `BR-EVT-006`、`SPEC-100` §13.1・`DB-SEED-003`、`SPEC-110` `API-ADM-CNT-002`、本書 `TST-DB-012`・`TST-SEED-003` のTest。Eventの名称のCHECKはMigration Test（§22 の4）の対象。管理APIの `name` のTest Case IDは実装のWork Planが割り当てる）
- `UCR-100-001〜003`: `INCORPORATED`（`SPEC-100` §§13.4,14.1,16〜19,24,39,47〜49）
- `UCR-110-001`: `INCORPORATED`（`SPEC-110` Cart／eligibility／Logo／Orderサマリー契約、§27.2の個別Case）
- `UCR-110-004`: `INCORPORATED`（`SPEC-110` `API-PUR-ELG-001`・§27。`UCR-RELSCOPE-001` の一部）
- `UCR-110-015`: `INCORPORATED`（`SPEC-110` §26.2 `API-PUB-GDS-001〜004`、`API-PUB-010〜011`、本書 §27.2 `TST-API-010`のTest）
- `UCR-110-029`: `INCORPORATED`（`SPEC-110` §26.3 `API-PUB-KRK-001〜006`、`API-PUB-006〜009`、§27、本書 §27.2 `TST-API-011`のTest）
- `UCR-RELSCOPE-001`: `INCORPORATED`（`SPEC-200 §7.5`、`SPEC-180 §44`、本書 §27・§74・§79.1）
- `UCR-110-003`: `INCORPORATED`（`SPEC-110 §18.1` `API-IDM-003〜010`、`SPEC-100 §43.1` `DB-IDM-001〜003`、本書 §28.1 `TST-IDM-004〜008`のTest）
- `UCR-100-005`: `INCORPORATED`（`SPEC-100 §43.1` の `created_at` / `expires_at` の保証の主体と手段、本書 §28.1 `TST-IDM-004` (1) のTest）
- `UCR-130-001〜004/006`: `INCORPORATED`（`SPEC-060` / `SPEC-110` / `SPEC-120` / `SPEC-130`）
- `UCR-130-005`: `DEFERRED_NONBLOCKING`（`SPEC-100`、speculative indexなし）
- `UCR-150-001`: `INCORPORATED`（`SPEC-110 §48.5` `API-ADM-REC-003〜007`）
- `UCR-150-002`: `INCORPORATED`（`SPEC-130 §41.5` 等のwiring、`SPEC-110 §48.5` command）
- `UCR-150-003`: `INCORPORATED`（`SPEC-150` `REL-DB-001` / `REL-DB-011` / §11の`55P03`行、§24 / §49 / §77のTest）
- `UCR-030-003`: `INCORPORATED`（`SPEC-030` §16.3・§16.4・`BR-GDS-006`、`SPEC-100` §40・§47・§48、`SPEC-070` §27・`PAY-FLR-004`・`PAY-FLR-008`、`SPEC-040` §30.2、`SPEC-050` §18.11・§18.12、本書 `TC-API-004-003` のTest）
- `UCR-110-019`〜`020`: `INCORPORATED`（`SPEC-110` §30 `API-ORD-002`、§18.1 `API-IDM-004`、§31 `API-ORD-001`・`API-ORD-003`、`SPEC-100` §43.1 `DB-IDM-002`・§48。Provider操作の前の記録による `409 IDEMPOTENCY_KEY_REUSED` と同時要求の直列化を含め、Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-070-001`〜`002`: `INCORPORATED`（`SPEC-070` §11・`PAY-CHK-007`・`PAY-CHK-010`、`SPEC-110` §29 手順9、`SPEC-090` §12.3、`SPEC-100` §32、本書 §32・§38のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-150-007`: `INCORPORATED`（`SPEC-150` `REL-PAY-013`・§21.1・§21.2・§42、`SPEC-110` §29 手順4、`SPEC-100` §48、本書 §32・§50・§51・§62のTest）
- `UCR-110-021`: `INCORPORATED`（`SPEC-110` §21・§32・§32.2・§50。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-140-005`: `INCORPORATED`（`SPEC-140` `SEC-PAY-011`・`SEC-PAY-012`、`SPEC-110` §32 手順5、`SPEC-070` §17.1・`PAY-WHK-015`、`SPEC-160` `OBS-SEC-012`、本書 §47 のTest）
- `UCR-110-022`: `INCORPORATED`（`SPEC-110` §32 手順6・8・9・16・§32.2、`SPEC-150` `REL-WHK-004`、`SPEC-070` `PAY-WHK-008`、本書 §32 のTest）
- `UCR-110-023`: `INCORPORATED`（`SPEC-110` §29 手順3・「手順4〜11の分岐の応答」・§61 Acceptance 63、本書 §32 のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-180-009`: `INCORPORATED`（`SPEC-180` §30.2 `INF-PRV-005`・§29・§40、`SPEC-140` §46.1・§85、`SPEC-160` §30 `OBS-WHK-005`、本書 §47 のTest）
- `UCR-070-003`: `INCORPORATED`（`SPEC-070` §8・§17.1・`PAY-WHK-015`、`SPEC-110` §32 手順5、本書 §47・§18のTest）
- `UCR-150-006`: `INCORPORATED`（`SPEC-150` `REL-REC-018〜019`・§43、`SPEC-110` §30・§48.3.8、`SPEC-100` §19・§40・§43・§48、本書 `TC-API-004-003` のTest）
- `UCR-150-011`: `INCORPORATED`（`SPEC-150` `REL-PAY-017`・`REL-REC-021`・§43、`SPEC-070` §19 `PAY-WHK-017`、`SPEC-100` §43、`SPEC-110` §32 手順14・15・§32.1・`API-ADM-REC-004`・§61 Acceptance 71、本書 §32のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-150-012`: `INCORPORATED`（`SPEC-150` `REL-PAY-018`・`REL-PAY-019`・`REL-WHK-010`・`REL-REC-021`・`REL-REC-022`・§43、`SPEC-070` §10・§18・§19・§20、`SPEC-100` §43・§48、`SPEC-110` §32・§61 Acceptance 78、本書 §32のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-150-013`: `INCORPORATED`（`SPEC-150` `REL-WHK-011`、`SPEC-070` §40、`SPEC-110` §32・§61 Acceptance 80、`SPEC-140` `SEC-PAY-011`、本書 §32のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-160-009`: `INCORPORATED`（`SPEC-160` §30.2 `OBS-WHK-006`〜`008`・§59 の81、`SPEC-150` `REL-PAY-018`・`REL-PAY-019`・Acceptance 62、本書 §55のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-110-035`: `INCORPORATED`（`SPEC-110` §33 `API-TKT-003`・§61 Acceptance 79、`SPEC-080` §16・§42・§43、`SPEC-150` §30・§43・`REL-REC-023`、`SPEC-100` §43・§48、本書 §35のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-070-004`: `INCORPORATED`（`SPEC-070` `PAY-CFM-015`・§42、`SPEC-100` `DB-PAY-008`、`SPEC-110` §32・§32.1・`API-ADM-REC-004`、本書 §32のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-150-008`〜`009`: `INCORPORATED`（`SPEC-150` `REL-PAY-014`・`REL-PAY-015`・`REL-REC-020`・§21.2・§42・§43、`SPEC-100` §43、本書 §50・§51のTest。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-150-010`: `INCORPORATED`（`SPEC-150` `REL-PAY-016`・§11、`SPEC-110` §30 手順3と表、`SPEC-070` §6・§11・§25・§27・`PAY-FLR-003`・§30、`SPEC-160` `OBS-PAY-010`・§59 の74、本書 §17.1・§18・§32のTest（Payment Deadlineの前の `checkout.session.expired` の処理を含む）、§49のmirror。Test Case IDは実装のWork Planが §5 に従って割り当てる）
- `UCR-140-002`: `INCORPORATED`（`SPEC-110` §21の405 / 415、`SPEC-140` `SEC-API-022`、§26のTest）
- `UCR-140-003`: `INCORPORATED`（`SPEC-140` Part XIII / `SEC-API-030`、`SPEC-110` §21 / §24.1 / §56.1、`SPEC-150` §58.1、`SPEC-160` §24.1 / §42 / `OBS-ALT-041〜042`、`SPEC-180` §17.1〜§17.2 / §28.1〜§28.2、§47.1のTest）
- `UCR-170-001`: `INCORPORATED`（`SPEC-110 §41 / §46〜§48` のOperation ID completeness gap解消）
- `UCR-180-001`: `INCORPORATED`（`SPEC-180 §45.3` `INF-SEED-001〜006`、`SPEC-100 §13.5` `DB-SEED-001〜007`、`SPEC-160 §37` `OBS-AUD-014`、本書 §22.1 `TST-SEED-001〜006`のTest）
- `UCR-180-003`: `INCORPORATED`（`SPEC-180 §40` `INF-HLT-006`、本書 §22 項目9のTest、§16 `TST-DB-002` のreadiness用の接続に限る例外）
- `UCR-180-007`: `INCORPORATED`（`SPEC-180 §45.3` `INF-SEED-002〜006`、`SPEC-100 §13.5` `DB-SEED-001〜005`、`SPEC-090` `KRK-GEN-001`、`SPEC-160 §37` `OBS-AUD-014`、本書 §22.1 `TST-SEED-001〜006`のTest）
- `UCR-120-001`: `INCORPORATED`（`SPEC-120 v3.0.0`、本書 v2.19.0。Email ProviderをZoho ZeptoMailに変えた。§2、§3、§5、§7、§8、§13、§17.2のsimulator、§18〜§21（§19のWebhook fixture、Fault Pointの名前 `FP.EMAIL.DURING_PROVIDER_CALL`）、§23、§40、Part XIIの§43・§44、§47、§47.1、§49〜§51、§56、§59、§63〜§65、§73、§77、§78を書き換えた。Unknown Resultでは再送せず照合だけで確定すること、22時間の照合期限、`webhook_request_id` のdedupe、`mailagent_key` の照合をTestする。`SPEC-120` §56 の `OPEN-MAIL-1〜10` の挙動は、確定した事実だけをfixtureとsimulatorへ写す。版はMINORとした（利用者の決定、2026-12-09）。G-d9。利用者の決定、2026-12-21で、§19・§44・§47のZeptoMailの `ts` の許容を過去24時間・未来300秒にし、再配信のfixtureとTestを加えた。PR #165 のレビュー（利用者の決定、2026-12-22）で、§19・§23・§44に、eventごとのreceipt（`event_index`）と `provider_correlation_key` による再照合のTestを加えた。同じレビューで、`BLOCKED` の後に一致したeventを自動で適用しないTestと、Business DBの復元後に自動で再送しないTestと、provider callの途中に届いたWebhookの競合のTestを加え、複数eventのrequestを適用しないTestに改めた。PR #166 のレビューによるspikeの記録の訂正（利用者の決定、2026-12-22）で、§19 の再配信fixtureを「その後は届けない」から、それより後の再配信を前提にしない書き方に改めた。PR #165 のレビュー（利用者の決定、2026-12-23）で、§43 に、`BLOCKED` のJobを `API-ADM-REC-006` で照合するTestと、復元時に `PREPARED` のAttemptを `UNKNOWN` にするTestと、復元後のJobのretryに `restore_unsent_confirmed` を必須とするTestと、`UNKNOWN_RESULT` のJobをclaimせずにprobeで照合するTestと、22時間の期限をprobeの回数と切り離すTestと、`mailagent_key` 不一致のreceiptを照合に使わないTestと、復元後のJobのcancelに `restore_unsent_confirmed` を必須とするTestと、復元後のJobをsuppressionで取り消さないTestと、leaseを失ったworkerが送信しないTestと、result `UNKNOWN` のAttemptが残るJobをcancelできないTestと、22時間を過ぎて `BLOCKED` にする前に届いたeventを `IGNORED` で残すTestを加えた）

Canonical化済みoperationは §27.1／§27.2 のoperation-family Test対象とし、上記既知UCRのうち `UCR-130-005` のみ未反映として期待値を先取りしない。反映済みoperationへTest Caseを追加し、存在しないoperationを発明しない。新たなUCRはOwner本文への反映状況を個別確認し、自動的にINCORPORATEDと推定しない。

## 79. UCR-170-001 — SPEC-110のOperation ID completeness

- **Status:** `INCORPORATED`（`SPEC-110 v1.1.0` でOperation ID completeness gapは解消済み）
- **Canonical evidence:** `SPEC-110 §41 / §46〜§48` の全canonical routeに一意な `API-*` Operation IDが付与され、`API-ADM-READ-001` が1 route 1 ID / 1:1 traceabilityを規定する。`SPEC-160` correlation / Audit Eventは同IDをexactに使用する。
- **本書側反映:** §3.2、§27、§27.1、Acceptance 43 / 50。
- **残作業:** なし。

## 79.1 UCR-RELSCOPE-001 — Mounted Operation Set

- **Status:** `INCORPORATED`（`SPEC-200 §48`、`SPEC-180 §44`）
- **Canonical evidence:** `SPEC-180 §44` のRelease Manifestの `mounted_operation_ids`、`SPEC-200 §7.5` の `ACC-GEN-029〜031`。
- **本書側反映:** §27、§27.1、§66、§74、§77、`TST-COV-004`、`TST-COV-005`。
- **残作業:** なし。

---

# Part XXVI — Implementation Guidance Boundary

## 80. Tool / framework choice

本仕様はTest contractをCanonicalに定義する。実装時の標準選択は次とするが、package version固定はDependency / Infrastructure管理へ委譲する。

- TypeScript Unit / Integration / API: Vitest互換runner
- Browser E2E: Playwright互換runner
- PostgreSQL: deployed Neon projectと同majorのephemeral PostgreSQL
- HTTP: Hono production appをin-processまたはreal socketで起動可能なharness

Frameworkを変更する場合もTest Rule、coverage、parallelism、runner retry、artifact redaction、real PostgreSQL requirementを弱化しない。

## 81. AI implementation contract

Codex等のAI agentがTestを追加するときは次の順序で行う。

1. upstream Rule IDを特定する。
2. 最低の再現可能Test levelを選ぶ。
3. critical / concurrency / fault injection要否を判定する。
4. fixture / clock / provider scenarioを既存registryから選ぶ。
5. expected DB / Provider / Audit postconditionを明示する。
6. Test Case IDとmanifestを追加する。
7. redaction assertionを必要に応じて追加する。
8. suite実行後、semantic coverage欠損を確認する。

AIはpassing implementationに合わせてexpected stateを変更してはならない。実装が上流仕様と不一致ならimplementation defectとして扱い、上流仕様を変える必要がある場合だけSPEC-000のUCR手続へ進む。

---

# Part XXVII — Final Verification Checklist

## 82. 出力前 / 実装前確認

- System Boundaryを変更していない。
- `INV-010-01〜10`全てにTest responsibilityがある。
- Unit fakeだけでDB constraint保証済みとしていない。
- E2Eだけにcritical invariantを押し込んでいない。
- concurrencyを実同時実行できる。
- Idempotency layerを区別している。
- `request_id`をIdempotency Authorityにしていない。
- Provider Result UnknownをTestできる。
- retry exhausted / budget exhaustedをTestできる。
- reconciliation / Consistency ReviewをTestできる。
- automatic / manual recoveryをTestできる。
- Security Fail ClosedをTestできる。
- Audit append-only / transaction atomicityをTestできる。
- raw QR / Token / Secret / Emailをartifactへ不要に出さない。
- Metric high-cardinality禁止をTestできる。
- Alert threshold/window/minimum/cooldownをTestできる。
- `UCR-130-001〜004/006`および`UCR-150-001〜002`をCanonical operationとしてTestし、`UCR-130-005`のみ未反映としている。
- Production Provider / Secret / dataへ標準suiteが依存しない。
- critical Testのrunner retry / quarantineでfailureを隠さない。
- Coverage thresholdが具体値である。
- Test fixture / clock / fault injection contractが具体化されている。
- `UCR-170-001`はINCORPORATEDであり、canonical Operation ID manifestをTestし、method / path fallbackをfeature coverageとして登録していない。
- 長期運用される完成システムを対象としている。
