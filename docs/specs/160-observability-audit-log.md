---
spec_id: SPEC-160
title: Observability and Audit Log
version: 2.22.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
  - SPEC-030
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
related_specs:
  - SPEC-040
  - SPEC-050
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 160 Observability / Audit Log

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるApplication Log、Metric、Dashboard、Alert、Audit Event、Request / Operation / Business Cause Correlation、Security / Reliability observability、Retention、Redaction、Sampling、およびIncident Investigation contractを定義する。

本書は **Application Log / Metric / Alert / Audit Event / Correlation / Observability ContractのCanonical Owner** である。

本書は上流Canonical Ownerが定義したDomain State、API endpoint、Database schema、Authentication / Authorization、Payment / Refund lifecycle、QR format、Notification lifecycle、Administrator / Staff operation、Security Control、Reliability / Retry / Reconciliation / Recovery ruleを変更しない。Observability都合で次を行ってはならない。

- `request_id` をBusiness CauseまたはIdempotency Authorityへ昇格する。
- retry回数、timeout、backoff、reconciliation cadence、Recovery Runbookを再定義する。
- Provider Result Unknownを成功または失敗へ推測する。
- Application LogやMetricをBusiness DatabaseのSystem of Recordへ昇格する。
- raw QR、Credential、Secret、不要なPIIを「調査のため」という理由で記録する。
- Audit Event欠落を通常Application Logで代替する。
- Security Fail ClosedをAvailability向上のためskipする。
- `recovery.exception.execute` をgeneric superuser、任意state editor、任意SQL実行権限として扱う。
- `UCR-130-005`（operational index、`DEFERRED_NONBLOCKING`）を反映済みと仮定する。

本書はMVP、Step1、Step2等の実装フェーズでObservabilityを分断しない。長期運用される完成システムを対象とする。

---

## 2. 適用範囲

本書は次へ適用する。

- React SPA / Cloudflare Pagesの静的配信・build / deploy evidence（Web server runtimeは存在しない）
- Hono API / Railway
- Neon Authとのserver-side verification / lookup
- Neon PostgreSQL / Drizzle ORM / `pg`
- Stripe Checkout / Payment / Refund / Stripe Webhook
- Entry Ticket / Karaoke Ticket / QR / Check-in
- Karaoke Slot / Hold / Reservation
- Goods / Inventory / Allocation / Handoff
- Notification Request / Email Delivery Job / Delivery Attempt / ZeptoMail
- ZeptoMail Webhook
- Administrator / Staff privileged operation
- scheduled reconciliation / automatic repair / stuck detection
- Consistency Review / manual recovery
- Security Fail Closed / abuse / configuration failure
- Audit Event persistenceとAudit data access
- incident investigationに必要なcorrelation

本書は次をCanonicalには定義しない。

- Monitoring SaaS、log backend、metric backend、collector、agent、dashboard製品の選定
- Cloudflare Pages / Railway / Neon / external observability productのdeployment wiring
- scheduler製品、alert delivery product、on-call destinationの具体設定
- Provider自身のSLA、log保存保証、monitoring productの保証値
- retry / reconciliation cadence / Recovery Runbookそのもの

これらのInfrastructure具体化は `SPEC-180` が担当する。ただし、何をどのfield、metric、Audit Event、alert conditionとして観測するかは本書で固定する。

---

## 3. 依存仕様と採用理由

| Spec | 本書が直接利用するCanonical contract |
|---|---|
| `SPEC-000` | Canonical Owner、`depends_on`、情報源優先順位、Upstream Change Request、AI実装容易性、1ファイル1チャット |
| `SPEC-010` | System Boundary、System of Record、Actor、`INV-010-01〜10` |
| `SPEC-020` | `FR-AUTH-*`、Payment / Ticket / Karaoke / Goods、`FR-EML-*`、`FR-ADM-*`、`FR-STF-*`、`FR-XFN-*` |
| `SPEC-030` | Domain Entity / State / Business Rule / `DI-030-*`、Consistency Review Caseの意味 |
| `SPEC-060` | Authentication / Authorization、Role / Capability、last Administrator protection、`recovery.exception.execute`境界 |
| `SPEC-070` | Checkout Attempt、Payment Binding、Stripe Webhook、Refund、Provider Result Unknown、Business Cause |
| `SPEC-080` | Ticket / QR / Check-in、QR Token保護、single-use / conflict loser |
| `SPEC-090` | Karaoke Slot / Hold / Reservation、期限・no-resale・time predicate |
| `SPEC-100` | physical schema、Public Reference、Payment / Webhook / Refund / Review persistence、§44 Audit persistence delegation |
| `SPEC-110` | API Operation ID、`request_id`、HTTP error、idempotency、Admin / Staff server operation |
| `SPEC-120` | Notification / Email Job / Attempt / ZeptoMail correlation / webhook / Unknown Result |
| `SPEC-130` | Admin / Staff operation、Audit-ready context、Recovery UI、Admin/Staff Handoff semantics、authoritative read/filter、recovery wiring |
| `SPEC-140` | Secret / PII / raw QR redaction、Provider data boundary、Security Fail Closed、abuse control |
| `SPEC-150` | failure class、timeout、retry、reconciliation、stuck、Consistency Review、Recovery Runbook、canonical recovery command mapping |

`SPEC-040` / `SPEC-050` はUser Flow /一般利用者Pageのincident contextとして関連するが、Observability contractの直接定義元ではないため `related_specs` とする。

### 3.1 Canonical operation familyの扱い

`UCR-130-001` / `002` / `003` / `004` / `006` および `UCR-150-001` / `UCR-150-002` が要求したCapability、API、Admin UI、Recovery commandはCanonical化済みであり、対応するoperationには本書の同一Audit / Log / Metric / Correlation contractを適用する。`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` として残す。

- Canonical化済みのOperation ID（`SPEC-110` owner）には、`request_id`、`operation_id`、`operation_execution_id`、Business Cause / provider reference correlation、actor、target Public Reference、result classification contractを適用する。
- Admin authoritative read / filter（`SPEC-110 §41 / §48.3`）、特に `API-ADM-HOF-001` / `API-ADM-HOF-002` はserver-side queryとしてoperation-level Application Log / Metric / correlationをemitし、Audit Eventを要求しない（readはBusiness mutationではない）。
- Sales config mutation（`API-ADM-ENT-SALES-003` / `API-ADM-KRK-SALES-003`）、Admin Goods Handoff command（`API-ADM-HOF-003`）、explicit recovery command（`API-ADM-REC-003〜007`）は §37 のrequired Audit targetとする。
- `recovery.exception.execute` を理由に、存在しないgeneric recovery operationを本書から新設しない。
- secret、raw QR、raw provider body、full Email、Internal IDをAudit / Log / Metricへ含めない。

### 3.2 Audit tableの委譲

`SPEC-100 §44 Audit persistence boundary` は、generic audit tableを先取りせず、**SPEC-160が後方互換migrationで専用append-only audit tableを追加する**ことを明示している。本書の `app.audit_events` はこの限定委譲に基づく。その他の既存Business tableのState / Column / Constraintを本書から変更しない。

---

## 4. Canonical Terms

| Term | 意味 |
|---|---|
| Application Log | runtime diagnosis、request processing、dependency、retry、performance、worker execution等を追跡するmachine-readable event |
| Audit Event | 誰が、どの権限で、どのServer operationを、何へ実行し、認可・precondition・Business effectがどうなったかをappend-onlyで記録するsecurity / operational record |
| Metric | bounded-cardinality labelで集約されるCounter / Histogram / Gauge |
| Alert | Metricまたはbounded event aggregateが本書の条件を満たしたことを運用者へ通知可能にするsignal |
| `request_id` | 1 HTTP requestのcorrelation ID。Business Cause / Idempotency Authorityではない |
| Operation ID | `SPEC-110` のAPI Operation ID、または本書で定義するbounded internal operation key |
| Operation Execution ID | 1回のserver operation / worker item実行を表すUUID。retryごとに別値 |
| Business Cause | 上流仕様が定義する、同じDomain effectを最大1回へ収束させる原因 |
| Correlation Fingerprint | replay可能なIdempotency Key等をrawで記録せず安全に同一性だけ確認するHMAC fingerprint |
| Provider Reference | Stripe / ZeptoMailのallowlisted non-secret operational identifier |
| Consistency Review Reference | `app.consistency_review_cases.public_ref` |
| Recovery Execution ID | 1回のautomatic / manual recovery executionを一意に識別するUUID |
| Security Event | Security Controlの拒否、Fail Closed、abuse、configuration failure等を表す観測event |
| Observability Failure | log sink、metric exporter、Audit persistence、alert delivery、dashboard等の観測component自身のfailure |

---

## 5. Rule ID体系

| Prefix | Category |
|---|---|
| `OBS-GEN-*` | Observability general / architecture |
| `OBS-LOG-*` | Structured Application Log |
| `OBS-COR-*` | Request / operation / business / provider correlation |
| `OBS-AUD-*` | Audit Event / persistence / access |
| `OBS-MET-*` | Metric / cardinality |
| `OBS-ALT-*` | Alert / noise control |
| `OBS-DB-*` | Database observability |
| `OBS-AUTH-*` | Authentication / Authorization observability |
| `OBS-PAY-*` | Stripe / Payment / Refund observability |
| `OBS-TQR-*` | Ticket / QR / Check-in observability |
| `OBS-KRK-*` | Karaoke observability |
| `OBS-GDS-*` | Goods / Inventory / Handoff observability |
| `OBS-EML-*` | Notification / ZeptoMail observability |
| `OBS-WHK-*` | Webhook observability |
| `OBS-REC-*` | Retry / reconciliation / recovery observability |
| `OBS-SEC-*` | Security / redaction / sampling / environment |

同一Rule IDを別の意味へ再利用してはならない。

---

# Part I — Observability Architecture

## 6. Observability Objective

**OBS-GEN-001:** Observabilityは、System of Recordを置換せず、Business Database / Provider Authority / Auth Authorityのcurrent stateとevent historyを安全に調査できる補助契約として実装する。

**OBS-GEN-002:** 1つのincidentについて、少なくとも `request_id`、Operation ID、Business Cause、target Public Reference、Provider Reference、Consistency Review Reference、Recovery Execution IDの該当値を辿れる構造にする。

**OBS-GEN-003:** Observabilityのためのside effectがBusiness invariantを弱化してはならない。Security / authorization / signature / DB constraintをskipしてlogだけ成功させるfallbackは禁止する。

**OBS-GEN-004:** Application Log、Metric、Audit Eventは用途を分離する。Metricはaggregation、Application Logはruntime diagnosis、Audit Eventはprivileged / security-sensitive Business operationの長期追跡を担う。

**OBS-GEN-005:** Observability dataはProduction / nonproductionで物理またはlogical datasetを分離し、Production dataをdevelopment datasetへ複製しない。

**OBS-GEN-006:** ProviderのSLAや外部monitoring productの保存保証を本仕様の保証値として扱わない。本書のretention値は本システム側の運用policyである。

## 7. Logical emission points

Canonical emission pointを次とする。

1. HTTP request context確立時
2. Authentication / Principal resolution完了時
3. authorization / ownership / capability判定時
4. Server operation開始・終了時
5. DB transaction / statement / lock / retry時
6. Provider request開始前・結果判定後
7. Webhook署名判定・receipt dedupe・processing完了時
8. Domain effect commit後
9. worker claim / attempt / release / stuck判定時
10. reconciliation item開始・結果判定時
11. Consistency Review open / dedupe / resolve / recurrence時
12. automatic / manual recovery開始・終了時
13. Security Fail Closed / configuration failure時
14. Audit Event persistence時

Applicationコードは各layerで自由文を出すのではなく、本書のevent schemaを通す。

---

# Part II — Correlation Contract

## 8. `request_id`

`SPEC-110` の規則を維持する。

- 型: UUID string
- HTTP requestでは必須
- incoming `X-Request-Id` がcanonical UUID（`SPEC-110` §17 の定義）なら採用する
- 欠落 / 無効ならHono APIが生成
- response `X-Request-Id` とerror envelopeの `request_id` と一致
- background workerでは原則 `null`
- React SPAがBrowser requestを起点にHono APIを呼ぶ場合、Webは有効な既存UUIDを引き継ぐか新規UUIDを生成して `X-Request-Id` としてforwardし、Hono APIのvalidationを受ける。同じ論理HTTP chainのWeb/API logは同じ `request_id` で相関可能にする。

**OBS-COR-001:** `request_id` はcorrelation専用であり、Business Cause、Transport Idempotency Key、Provider Idempotency Key、DB unique authorityへ使用しない。

## 9. Operation correlation

### 9.1 `operation_id`

- API: `SPEC-110` の `API-*` Operation IDをexactに使用する。
- Notification Admin API: `SPEC-120` が定義した `API-ADM-EML-*` を使用する。
- ZeptoMail Webhook: `SPEC-120` が定義した `API-WHK-EML-001` を使用する。
- 非HTTP内部処理は次のbounded internal keyだけを使用する。

```text
WORKER.EMAIL.DELIVERY
WORKER.EMAIL.CLAIM_RECOVERY
WORKER.KARAOKE.HOLD_EXPIRY
RECON.ORDER.PREPARED
RECON.CHECKOUT.UNKNOWN
RECON.ORDER.AWAITING_PAYMENT
RECON.ORDER.REVIEW_REQUIRED
RECON.STRIPE_WEBHOOK
RECON.REFUND
RECON.ENTITLEMENT_COMPLETENESS
RECON.TICKET_CHECKIN
RECON.KARAOKE_RELATION
RECON.GOODS_INVENTORY
RECON.GOODS_HANDOFF
RECON.NOTIFICATION_MISSING
RECON.ZEPTOMAIL_UNKNOWN
RECON.ZEPTOMAIL_WEBHOOK
RECON.QR_KEY_MIGRATION
RECOVERY.AUTOMATIC
RECOVERY.MANUAL
RECOVERY.ADMIN_BOOTSTRAP
PROVISION.INITIAL_DATA_SEED
HTTP.UNMATCHED_ROUTE
STARTUP.SECURITY_CONFIGURATION
READINESS.SECURITY_CONFIGURATION
```

- `HTTP.UNMATCHED_ROUTE`、`STARTUP.SECURITY_CONFIGURATION`、`READINESS.SECURITY_CONFIGURATION` は、`security.fail_closed.triggered`（§22.2）とmetric `r39x_security_fail_closed_total` だけで使用する（`OBS-SEC-011`）。`HTTP.UNMATCHED_ROUTE` は、本節のOperation ID（`SPEC-110` の `API-*`、`SPEC-120` の `API-ADM-EML-*` と `API-WHK-EML-001`）を持つどのOperationにも一致しないHTTP request（未一致path、未対応method）を表す。Operation IDを持たない認証中継のroute（`SPEC-110` §23.1 の `/auth/*`）へのrequestも、`SPEC-110` §23.1 のallowlistに一致するか否かによらず、これに含める。これらのOperationに一致するrequestには使用しない。

**OBS-COR-002:** internal keyはAPI contractを新設するものではない。Metric / Logでbounded operationを識別するためだけに使用する。

### 9.2 `operation_execution_id`

- 型: UUIDv4
- 各server operation / worker item / reconciliation item開始時に生成
- 同一HTTP request内でも複数independent operationがあれば別ID
- retry attemptごとに新しいexecution ID。Clientの再送・replay（新しいHTTP requestとして新しいoperationを開始する）、worker item・reconciliation itemの再実行は、新しい実行として始まるため新しいexecution IDを持つ
- ただし、1つのHTTP requestのserver operationの中で `SPEC-150` `REL-DB-001` の自動transaction retry（`40001`、`40P01`、`55P03`）を行う場合は、全てのattemptで同じ `operation_execution_id` を使い、attemptは `attempt_number`（§15）で区別する。このretryは新しい実行ではない。worker item、reconciliation item、初期データの投入（`PROVISION.INITIAL_DATA_SEED`。`OBS-AUD-014`）の中の自動transaction retryは、この例外に含めず、attemptごとに新しいexecution IDを持つ
- Business Causeはretryで維持

**OBS-COR-003:** `operation_execution_id` をretry authorityにしない。

## 10. Business Cause correlation

上流でBusiness Cause / Business Cause Keyが永続化される処理では、safeな既存UUID / Public Referenceを `business_cause_ref` として記録する。

- 型: string, 1..128
- UUIDの場合はcanonical lowercase
- raw keyがSecret / replay可能値の場合は直接記録せず§11のfingerprintを使う
- Business Causeが存在しないpure readでは `null`

**OBS-COR-004:** Application Logが新しいBusiness Causeを生成してはならない。

## 11. Idempotency Keyの安全なfingerprint

Transport `Idempotency-Key`、Stripe idempotency key、ZeptoMailのProvider Correlation Key（`SPEC-120` §25）は通常log / Audit Eventへrawで保存しない。

Canonical fingerprint:

```text
HMAC-SHA-256(key = OBS_CORRELATION_HMAC_KEY,
            message = <domain> || 0x00 || UTF8(raw_value))
truncate first 16 bytes
lowercase hex encode
```

出力は32文字のlowercase hexとする。

Domain separation string:

```text
r39x/obs/v1/transport-idempotency
r39x/obs/v1/stripe-idempotency
r39x/obs/v1/zeptomail-correlation
r39x/obs/v1/network-source
r39x/obs/v1/auth-subject
```

`OBS_CORRELATION_HMAC_KEY` はProduction / nonproductionで別keyを使用し、Secretとして `SPEC-140` のkey managementへ従う。raw input、HMAC key、intermediate digestをlogしない。

Fields:

- `transport_idempotency_fp`
- `provider_idempotency_fp`
- `correlation_key_version`

`correlation_key_version` はbounded integerであり、Secretではない。

`provider_idempotency_fp` は、Stripeではidempotency key（domain `stripe-idempotency`）、ZeptoMailではProvider Correlation Key（domain `zeptomail-correlation`）のfingerprintを入れる。列名は既存のAudit schemaとの互換のため変えない（`UCR-120-001`）。

**OBS-COR-005:** fingerprintは同一値のcorrelationにのみ使用し、認可、Idempotency判定、Provider retry authority、Business Cause生成に使用しない。

**OBS-COR-006:** fingerprint key rotation後、過去fingerprintを再計算するためraw idempotency keyを保存してはならない。cross-version correlationが必要なBusiness recordでは既存DB relationを使用する。

## 12. Provider correlation

Application Log / Audit Eventのrestricted datasetでは、既に上流DBへ永続化される次のProvider identifierをexact valueで記録してよい。

### Stripe

- Stripe Event ID
- Checkout Session ID
- PaymentIntent ID
- Charge ID
- Refund ID

### ZeptoMail

- ZeptoMail `request_id`（`provider_message_id`）
- verified `webhook_request_id` / provider event key

禁止:

- Stripe secret key / webhook signing secret
- Payment Method secret、card number、CVC
- provider response body全文
- raw webhook body
- ZeptoMail Send Mail token / Webhook Authentication Key

**OBS-COR-007:** Provider Referenceはlog / auditのdrill-down用であり、Metric label、alert grouping key、Client-facing error detailへ使用しない。

**OBS-COR-008:** Provider identifierが未確定のUnknown Resultでは、存在を推測せず `null` とし、Checkout Attempt / Refund Record / Email Delivery AttemptのPublic Referenceで追跡する。

## 13. Consistency / Recovery correlation

- `consistency_review_ref`: `app.consistency_review_cases.public_ref`
- `recovery_execution_id`: UUIDv4、manual / automatic recovery 1実行につき1件
- `recovery_kind`: bounded enum / operation-specific key

同一Caseを再評価する複数Recoveryは別 `recovery_execution_id` を持つ。

**OBS-COR-009:** resolved Caseの再発が `SPEC-150` 上別immutable causeで新Caseになる場合、observabilityも新Case refへ切り替え、過去Caseを上書きしない。

---

# Part III — Structured Application Log

## 14. Log serialization

Application Logは1 event = 1 JSON objectのstructured logとする。

- UTF-8
- timestampはUTC RFC 3339 milliseconds (`YYYY-MM-DDTHH:mm:ss.sssZ`)
- field名は `snake_case`
- `null` とfield欠落をschema上区別する
- free-form multiline messageをPrimary contractにしない
- event-specific fieldはZod等のruntime schemaでallowlist validationする

**OBS-LOG-001:** Production Application Logへrequest body / response bodyを自動dumpするmiddlewareを使用しない。

**OBS-LOG-002:** SQL全文、bind parameter、JWT payload全文、provider error object全文を自動serializeしない。

## 15. Common log fields

| Field | Type | Required | Rule |
|---|---|---:|---|
| `timestamp` | RFC3339 string | Yes | UTC milliseconds |
| `level` | `DEBUG\|INFO\|WARN\|ERROR` | Yes | §17 |
| `event_name` | string | Yes | §16 naming、3..96 chars |
| `service` | enum | Yes | `WEB\|API\|EMAIL_WORKER\|RECONCILIATION_WORKER\|RECOVERY` |
| `environment` | enum/null | Yes | `production\|staging\|development\|test`。`null` は起動時のSecurity Configuration validationの失敗で環境を確かめられない場合だけ（§22.2 `OBS-SEC-014`） |
| `deployment_ref` | string/null | No | deployment release identifier、Secret禁止 |
| `request_id` | UUID/null | Conditional | HTTP requestでは必須 |
| `operation_id` | string/null | Conditional | server operationが存在すれば必須 |
| `operation_execution_id` | UUID/null | Conditional | operation executionで必須 |
| `actor_type` | enum | Yes | §19 |
| `actor_ref` | string/null | Conditional | safe identifierのみ |
| `target_type` | bounded string/null | No | §20 |
| `target_ref` | string/null | No | Public Reference優先 |
| `result` | enum | Yes | `SUCCESS\|REJECTED\|FAILED\|PENDING\|NOOP` |
| `failure_class` | REL class/null | Conditional | non-successで分類可能なら必須 |
| `error_code` | bounded safe string/null | No | raw exception message禁止 |
| `duration_ms` | integer/null | No | 0以上 |
| `attempt_number` | integer/null | No | 1以上 |
| `is_retry` | boolean | Yes | 初回false |
| `business_cause_ref` | string/null | No | §10 |
| `transport_idempotency_fp` | hex32/null | No | §11 |
| `provider` | `STRIPE\|ZEPTOMAIL\|NEON_AUTH\|NEON_DB`/null | No | bounded |
| `provider_event_ref` | string/null | No | §12 |
| `provider_object_ref` | string/null | No | §12 |
| `provider_idempotency_fp` | hex32/null | No | §11 |
| `consistency_review_ref` | UUID/null | No | Public Reference |
| `recovery_execution_id` | UUID/null | No | recovery時 |
| `query_name` | bounded string/null | No | §26 stable repository operation |
| `http_method` | enum/null | No | HTTP時 |
| `http_route` | bounded route template/null | No | raw URL禁止 |
| `http_status` | integer/null | No | HTTP response時 |
| `schema_version` | integer | Yes | 初期 `1` |

`REL class` は次のexact valueを使用する。

```text
SUCCESS
TEMPORARY_FAILURE
PERMANENT_FAILURE
UNKNOWN_RESULT
CONFLICT_LOSER
CONSISTENCY_FAILURE
SECURITY_FAILURE
```

`result=SUCCESS` では `failure_class=SUCCESS` としてよい。non-successで `failure_class` を推測できないunexpected errorは `PERMANENT_FAILURE` ではなくsafe internal classification `TEMPORARY_FAILURE` または `CONSISTENCY_FAILURE` を無理に付けず、`error_code=UNEXPECTED_INTERNAL_ERROR` とし、最終分類前のeventでは `failure_class=null` を許可する。operation終了eventでは必ず分類する。

## 16. Event naming

Canonical pattern:

```text
<domain>.<subject>.<action>
```

- lowercase ASCII
- segmentは `a-z0-9_`
- 3〜5 segmentsを推奨
- outcome、ID、Email、URL、exception nameをevent nameへ埋め込まない
- outcomeは `result` / `failure_class` / `error_code` に格納

例:

```text
http.request.completed
auth.verification.completed
authorization.decision.completed
db.transaction.completed
db.transaction.retry_scheduled
payment.checkout.provider_call
payment.confirmation.completed
refund.provider_call
webhook.stripe.received
webhook.zeptomail.completed
ticket.issuance.completed
qr.rotation.completed
checkin.entry.completed
karaoke.hold.completed
goods.handoff.completed
email.delivery.provider_call
reconciliation.item.completed
consistency_review.lifecycle.changed
recovery.execution.completed
security.fail_closed.triggered
observability.audit.write_failed
```

**OBS-LOG-003:** dynamic resource referenceやerror messageを `event_name` に連結しない。

## 17. Log level

| Level | Production常時 | Semantics |
|---|---|---|
| `DEBUG` | No | local diagnosis / temporary targeted debug。通常Production streamへ常時出さない |
| `INFO` | Yes | normal mutation success、重要read summary、Conflict Loser / idempotent convergence、retry scheduling、reconciliation start/end、recovery success |
| `WARN` | Yes | retryable failure、Provider Result Unknown、authorization / security rejection、stuck detection、webhook duplicate anomaly、degraded dependency |
| `ERROR` | Yes | unexpected internal error、Consistency Failure、retry exhausted、Security Configuration invalid、audit write failure、recovery failure |

Canonical classification:

| Situation | Level |
|---|---|
| normal successful high-value mutation | `INFO` |
| normal successful high-volume read | `INFO` subject to sampling |
| expected `CONFLICT_LOSER` | `INFO` |
| `TEMPORARY_FAILURE` before retry budget exhausted | `WARN` |
| `UNKNOWN_RESULT` | `WARN` |
| retry exhausted | `ERROR` |
| `CONSISTENCY_FAILURE` | `ERROR` |
| ordinary authorization / CSRF / signature rejection | `WARN` |
| Security Configuration invalid / required Secret unavailable | `ERROR` |
| unexpected internal exception | `ERROR` |
| automatic / manual recovery success | `INFO` |
| manual recovery failure | `ERROR` |

StripeのProviderの呼出し（`payment.checkout.provider_call`、`refund.provider_call`）のlevelは §25 `OBS-PAY-010` が、`control_category=webhook_signature` の `security.fail_closed.triggered` のうち §30.1 の集約の対象外の拒否（signature検証の成功の後の拒否と、signature検証の入力の不正）のlevelは §22.2 `OBS-SEC-012` が、本表の分類を適用して定める。

**OBS-LOG-004:** Secret / PII redactionはlevelに関係なく同じ規則を適用する。

## 18. Error Object / Stack Trace

Productionでは次をCanonicalとする。

- expected Domain / Security / Provider failure: `error_code` + normalized categoryだけ。stack traceは通常保存しない。
- unexpected internal `ERROR`: restricted error datasetにsanitized stack traceを保存してよい。
- stack trace最大16 KiB、cause chain最大5階層。
- local variable dump、request body、response body、headers、Cookie、Authorization、SQL bind valueをstack trace metadataへ付けない。
- raw SQL error textは保存せず、SQLSTATE、named constraint、`query_name`、normalized DB categoryを保存する。
- raw Provider error objectは保存せず、HTTP status、allowlisted provider error code、request phaseのみ保存する。

NonproductionでもProduction Secret / Production PII / Production QR protected materialを投入しない。development/testではstack traceを常時利用してよいがredaction規則は同じである。

**OBS-LOG-005:** stack traceをClient error envelopeまたはnormal alert payloadへ転送しない。

---

# Part IV — Actor / Target Representation

## 19. Actor representation

`actor_type` は次のbounded enumとする。

```text
GUEST
AUTHENTICATED_USER
STAFF
ADMINISTRATOR
SYSTEM_WORKER
SCHEDULED_RECONCILIATION
EXTERNAL_PROVIDER
INFRASTRUCTURE_OPERATOR
```

### 19.1 Actor ref

- `GUEST`: `actor_ref=null`
- `AUTHENTICATED_USER` / `STAFF` / `ADMINISTRATOR`: Business Profile `public_ref`を優先
- Business Profile未解決だがAuth Subject correlationが必要なsecurity event、およびBusiness Profileを持たないPrincipalのConsistency Review lifecycle event（`OBS-REC-008`）: raw Auth Subjectではなく§11 `r39x/obs/v1/auth-subject` fingerprint
- `SYSTEM_WORKER`: bounded worker role (`email-worker`, `recovery-worker`等)。instance hostnameをactor identityにしない
- `SCHEDULED_RECONCILIATION`: bounded reconciliation key
- `EXTERNAL_PROVIDER`: `STRIPE` または `ZEPTOMAIL`。Provider webhookを人間Actorとして扱わない
- `INFRASTRUCTURE_OPERATOR`: emergency bootstrap等、`SPEC-150` が認めるout-of-band operationと、初期データの投入（`SPEC-180 §45.3`、`OBS-AUD-014`）だけ。deployment環境が提供するstable non-secret audit subjectを使用し、個人Email等を直接入れない

**OBS-COR-010:** Role / CapabilityはActor Typeの名前だけから推測せず、Audit Eventでは実際に評価されたRole / Capabilityを別fieldへ保存する。

### 19.2 Process-level events

API、Email Worker、Reconciliation Workerのprocessが、HTTP requestにもitemの処理にも属さずに出力するevent（§22.3 のreadinessの失敗、§22.4 の `worker.host.failed`、§22.5 の `process.startup.failed`、`OBS-SEC-014` の起動時の `security.fail_closed.triggered`）の `actor_type` と `actor_ref` は、processごとに次の値とする。

| process（§15 の `service`） | `actor_type` | `actor_ref` |
|---|---|---|
| API（`API`） | `GUEST` | `null` |
| Email Worker（`EMAIL_WORKER`） | `SYSTEM_WORKER` | `null` |
| Reconciliation Worker（`RECONCILIATION_WORKER`） | `SCHEDULED_RECONCILIATION` | `null` |

**OBS-COR-012:** 上表の値は、eventを出したprocessの種類を示すだけで、Principal、Role、Capability、認証の状態を表さない（`OBS-COR-010`）。APIの `GUEST` は、process単位のeventに解決済みのActorがいないことを示す。processの区別には `service`（§15）を使い、`actor_ref` にworkerのroleやinstanceを入れない。HTTP requestやitemの処理で出力するeventのActor（§19、§19.1）は、本節で変えない。

## 20. Target representation

`target_type` は少なくとも次をbounded registryとして使用する。

```text
ORDER
CHECKOUT_ATTEMPT
REFUND
ENTRY_TICKET
KARAOKE_TICKET
ENTRY_CHECKIN
KARAOKE_CHECKIN
KARAOKE_SLOT
KARAOKE_HOLD
KARAOKE_RESERVATION
GOODS
GOODS_ALLOCATION
GOODS_HANDOFF
NOTIFICATION_REQUEST
EMAIL_DELIVERY_JOB
EMAIL_DELIVERY_ATTEMPT
ROLE_ASSIGNMENT
CONSISTENCY_REVIEW
PUBLIC_CONTENT
ENTRY_TICKET_OFFERING
KARAOKE_SALES_CONFIGURATION
KARAOKE_EXCLUSIVE_SCOPE
SECURITY_CONFIGURATION
WEBHOOK_RECEIPT
```

`target_ref` はPublic Referenceを持つEntityではPublic Referenceを使用する。Public Referenceを持たないsupport rowは、直接addressable targetとせず、親のPublic Reference + bounded subtypeで追跡する。Internal bigint IDを通常log correlationへ使用しない。

**OBS-COR-011:** metric labelへ `target_ref` を使用しない。


# Part V — Domain / Reliability Application Events

## 21. Common result logging

Every server operation completion event MUST allow the following investigation tuple without relying on free-form text:

```text
operation_id
operation_execution_id
actor_type / actor_ref
target_type / target_ref
result
failure_class
error_code
business_cause_ref
provider / provider reference when relevant
consistency_review_ref when relevant
recovery_execution_id when relevant
```

**OBS-LOG-006:** If an upstream operation already has a canonical outcome/state, Observability MUST record that exact semantic and MUST NOT invent a replacement state.

## 22. Reliability event catalog

The following application event names are canonical minimum emission points for `SPEC-150` semantics.

| Event name | Required when | Key additional fields |
|---|---|---|
| `reliability.timeout.occurred` | a canonical system-side deadline is exceeded | `operation_id`, `duration_ms`, `provider/query_name`, `failure_class` |
| `reliability.retry.scheduled` | automatic retry is scheduled | `attempt_number`, `business_cause_ref`, `error_code` |
| `reliability.retry.attempted` | retry starts | `attempt_number`, `is_retry=true` |
| `reliability.retry.exhausted` | retry budget is exhausted | `attempt_number`, `failure_class` |
| `reliability.retry_budget.exhausted` | cause-level retry budget is exhausted | `operation_id`, `business_cause_ref` |
| `reliability.unknown_result.opened` | `UNKNOWN_RESULT` begins | target/provider refs, `attempt_number` |
| `reliability.unknown_result.resolved` | authority determines the result | `result`, `duration_ms`, provider refs |
| `reliability.stuck.detected` | `SPEC-150` stuck predicate becomes true | `target_type`, `target_ref`, `duration_ms` as age |
| `reconciliation.run.started` | one reconciliation run starts | `operation_id`, `operation_execution_id` |
| `reconciliation.item.completed` | each item is processed | target, result/failure, repair classification |
| `reconciliation.run.completed` | run ends | aggregate counts only |
| `recovery.automatic.completed` | automatic repair is attempted | `recovery_execution_id`, target, result |
| `consistency_review.lifecycle.changed` | open/dedupe/resolve/recurrence | `consistency_review_ref`, `error_code=reason_code`, `review_lifecycle_action`（§22.1） |
| `recovery.manual.started` | manual recovery command accepted for execution | `recovery_execution_id`, target, actor |
| `recovery.manual.completed` | manual recovery finishes or becomes unknown | result/failure/provider refs |
| `security.fail_closed.triggered` | Security Control blocks an operation because safe evaluation is impossible or rejects it | `control_category`（§22.2）, operation, failure class |
| `health.readiness.failed` | a readiness evaluation finds a failing item that is neither a security item nor DB unavailability（§22.3） | `error_code`（item）, `failure_class` |
| `worker.host.failed` | a Worker host step outside item processing fails（§22.4） | `error_code`, `operation_id`（job only）, `failure_class` |
| `process.startup.failed` | an API / Worker process fails and exits after startup Security Configuration validation succeeded and before it starts accepting requests or jobs（§22.5） | `error_code`（`STARTUP_*` step）, `failure_class=null` |

**OBS-REC-001:** Retry count, backoff, jitter, cadence and Runbook are read from `SPEC-150`; this table only defines observability emission.

**OBS-REC-002:** `UNKNOWN_RESULT` open/resolve events MUST be unsampled and MUST carry the same Business Cause and Attempt reference used by upstream processing.

**OBS-REC-003:** A `CONFLICT_LOSER` is a normal concurrency outcome and MUST NOT be promoted to a paging alert merely because it is a non-winner.

**OBS-REC-004:** Consistency Review dedupe MUST emit a lifecycle event pointing to the existing Case rather than pretending that a new Case was created.

### 22.1 Consistency Review lifecycle event

`consistency_review.lifecycle.changed` は、Consistency Review Case（`SPEC-150` Part XIV、`SPEC-100` §43）を開いたこと、既存Caseへ収束したこと、Caseをresolveしたことを記録する。本eventに固有の項目は次の表だけである。§15の共通項目には加えず、他のeventでは出力しない（§14、§49）。

| Field | Type | Required | Rule |
|---|---|---:|---|
| `review_lifecycle_action` | `OPEN\|RECURRENCE\|DEDUPE\|RESOLVE` | Yes（本eventだけ） | `OBS-REC-005` |

**OBS-REC-005:** `review_lifecycle_action` は、Caseを記録したtransactionの中（`23505` でabortした収束では `REL-DB-002` の再読込）で判定できる次の条件で決める。

- `OPEN`: 新しいCaseをINSERTした場合のうち、`RECURRENCE` に当たらないもの。
- `RECURRENCE`: 新しいCaseをINSERTし、そのCaseの `cause_discriminator` がresolve後の再発（`SPEC-150` `REL-REC-013`）を表す場合。`AUTH_PROFILE_RELATION_INCONSISTENT` では、`REL-REC-016` の `epoch-<n>` が `n ≥ 2` のとき（0件を観測した文と同じsnapshotで、同じ `auth_subject` のresolved Caseが1件以上あった）とする。`SPEC-150` が `cause_discriminator` に再発の判定を含めて定めていないreasonでは、新しいCaseは `OPEN` とする。
- `DEDUPE`: 同じ `dedupe_key` の既存Caseへ収束した場合（`SPEC-100` `DB-XFN-002`、`SPEC-150` `REL-REC-007`）。既存Caseがunresolvedかresolvedかを問わない（`REL-AUTH-009` のresolveとの競合を含む）。`consistency_review_ref` は既存Caseを指す（`OBS-REC-004`）。既存Caseのresolve状態を表す項目は設けない（Caseの行で確認する）。
- `RESOLVE`: Caseの `resolved_at` を設定した場合（`REL-REC-011`、`REL-REC-012`。`AUTH_PROFILE_RELATION_INCONSISTENT` では `API-ADM-REC-007` と `REL-REC-017`）。resolveの条件を満たさずCaseを変更しなかった場合は出力しない。既にresolvedのCaseへのreplay（`API-ADM-REC-007` の200 existing result）も `resolved_at` を設定しないため出力しない。

**OBS-REC-006:** 値ごとの共通項目を次とする。

| `review_lifecycle_action` | `level` | `result` | `failure_class` |
|---|---|---|---|
| `OPEN` | `ERROR` | `SUCCESS` | `CONSISTENCY_FAILURE` |
| `RECURRENCE` | `ERROR` | `SUCCESS` | `CONSISTENCY_FAILURE` |
| `DEDUPE` | `ERROR` | `NOOP` | `CONSISTENCY_FAILURE` |
| `RESOLVE` | `INFO` | `SUCCESS` | `SUCCESS` |

- 本eventの `result` はCaseの記録（lifecycleの変化または既存Caseへの収束）の結果を表し、`failure_class` は記録した不整合の分類を表す。`OPEN` / `RECURRENCE` の `result=SUCCESS` と `failure_class=CONSISTENCY_FAILURE` の組合せはこの定義による（§15の「`result=SUCCESS` では `failure_class=SUCCESS` としてよい」は許可であり、`OPEN` / `RECURRENCE` では `failure_class=SUCCESS` を用いない）。
- `DEDUPE` は、同じ不整合が続いていることの観測であり、§17の `CONSISTENCY_FAILURE` として `ERROR` とする。`REL-AUTH-009` が既存Caseへの収束をknown idempotent duplicateとして扱うことはDB上の分類（`REL-DB-002`）であり、§17の `INFO`（Conflict Loser / idempotent convergence）には当たらない。
- 全ての値で、`error_code` はCaseのreason code（`SPEC-150` §43）、`target_type` は `CONSISTENCY_REVIEW`、`target_ref` と `consistency_review_ref` はCaseのPublic Reference（同じ値）とする。Caseのprimary targetは本eventに含めず、Caseの行で確認する。
- `operation_id`、`operation_execution_id`、`request_id` は、Caseを記録したoperationのもの（§8、§9）とする。`RESOLVE` は、resolveしたRecoveryの `recovery_execution_id` を持つ（§13）。
- 本eventはoperation終了eventではなく、`http.request.completed` 等のoperation終了eventを置き換えない。本eventはApplication Logであり、§37が要求するAudit Eventを置き換えない（`OBS-GEN-004`）。§48により全ての値をsamplingしない。

**OBS-REC-007:** 本eventは、Caseの記録が確定した後にだけ、1回の記録または収束につき1件出力する。確定とは、Caseを記録したtransactionのCOMMITの成功を確認したこと、または `UNIQUE(dedupe_key)` の競合（`23505`）でabortした収束では `REL-DB-002` の再読込で既存Caseを確認したことをいう。後者はreasonを問わず適用する（`dedupe_key` の一意制約は全てのreasonのCaseにかかる。`SPEC-100` §43、`SPEC-150` `REL-REC-007`）。

- COMMITの成否が不明な場合（`UNKNOWN_RESULT`、`SPEC-150` `REL-DB-006`）は出力せず、`OBS-DB-004` の `reliability.unknown_result.opened` を出力する。その後の照合で新しいtransactionが既存Caseへ収束した場合は、そのtransactionの `DEDUPE` として出力する。
- rollbackしてretryしたattemptでは出力しない。retryの後にCOMMITしたattemptの記録だけを出力する。
- `UNIQUE(dedupe_key)` の競合（`23505`）によりtransactionがabortした収束（`REL-AUTH-009` の経路を含む）では、`REL-DB-002` の再読込で既存Caseを確認した後に `DEDUPE` を出力する。

**OBS-REC-008:** actorは§19.1に従う。

- Business Profileを持たないPrincipal（`API-AUTH-003`）がCaseを記録した場合は、`actor_type=AUTHENTICATED_USER`、`actor_ref` を検証済みAuth Subjectの§11 `r39x/obs/v1/auth-subject` fingerprintとする（§49.1）。Role・Business Profile Public Referenceを推測しない（`OBS-COR-010`）。`OBS_CORRELATION_HMAC_KEY` を利用できない場合は `actor_ref=null` として出力する（§52）。
- `API-ADM-REC-007` 等のAdministratorによるresolveは、`actor_type=ADMINISTRATOR` とBusiness Profile Public Referenceとする。
- 本eventに次を含めない: raw Auth Subject（Caseの `auth_subject` 列。`SPEC-100` `DB-XFN-004`、`OBS-SEC-007`）、`dedupe_key`（その一部を含む）とそのHMAC fingerprint（`SPEC-150` `REL-REC-016`、`OBS-COR-005`）、CaseのInternal ID、Caseの `details`。`actor_ref` のfingerprintはrequestを行ったAuth Subjectの§19.1の表現であり、`dedupe_key` の代わりではない。
- `AUTH_PROFILE_RELATION_INCONSISTENT` の `business_cause_ref` は `null` とする（`dedupe_key` はraw Auth Subjectを含み、§10のsafe referenceにならない）。

**OBS-REC-009:** `SPEC-150` `REL-AUTH-009` で、Profile再selectの0件を観測したattemptが `40001` / `40P01` / `55P03` によりretryされ、再評価で `200` / `201` となった経路には、専用のeventを出力しない。この経路ではCaseがcommitされないため、`consistency_review.lifecycle.changed` も出力しない（`OBS-REC-007`）。観測は§23の `db.transaction.retry_scheduled`（SQLSTATE、`query_name`）と `db.transaction.completed` で足りる（再評価の結果は不整合ではない）。

### 22.2 Security Fail Closed control category

`security.fail_closed.triggered` のcontrol categoryは、field `control_category` に格納する。値は次の有限集合とし、metric `r39x_security_fail_closed_total` の `control` label（§40、§42）にも同じ値を使う。Security Controlの判定内容と拒否の結果は `SPEC-140` が定義する。本節は観測上の分類だけを定義し、新しい拒否条件・HTTP status・error codeを追加しない。

| `control_category` | Security Control | 出力する失敗 |
|---|---|---|
| `authentication` | Authentication token verificationとAuth Subjectの取得（`SPEC-140` §15 手順2・4、`SEC-AUTH-001`、`SEC-AUTH-002`） | §24 の `AUTHENTICATION_REQUIRED`、`INVALID_CREDENTIAL`、`EXPIRED_CREDENTIAL`、`AUTH_SERVICE_UNAVAILABLE`、`JWKS_REFRESH_FAILED` |
| `email_verification` | Email verified check（`SPEC-140` §15 手順3、`SEC-AUTH-003`） | Email未確認（`SPEC-140` §84 `403 EMAIL_VERIFICATION_REQUIRED`）、§24 の `EMAIL_VERIFIED_STATE_UNAVAILABLE`、限定ビューにIdentityが存在しない場合（`SPEC-110` §24.1 の手順3、`SPEC-060` §8.3 の4。応答は `401 AUTHENTICATION_REQUIRED` のまま変えない） |
| `business_profile` | Business Profile resolution（`SPEC-140` §15 手順5） | §24 の `BUSINESS_PROFILE_UNRESOLVED`、`BUSINESS_PROFILE_INCONSISTENT`。Profile未解決を `409 STATE_CONFLICT` で返すOperation（`SPEC-110` `API-PUR-ELG-001`）でも本値とする |
| `authorization` | owner relation、current Role Assignment、Capability（`SPEC-140` §15 手順6、`SEC-AZ-*`、`SEC-AUTH-015`） | §24 の `ROLE_RESOLUTION_UNAVAILABLE`、`AUTHORIZATION_DENIED`、`CAPABILITY_DENIED`、`OWNERSHIP_MISMATCH`（owner-safe `404` を含む） |
| `request_origin` | Origin / Fetch Metadata、CORS preflight、Host header（`SPEC-140` §24、§29.2、§30、`SEC-API-004`〜`SEC-API-008`、`SEC-WEB-015`） | Originの欠落・不一致、許可しない `Sec-Fetch-Site`、許可しないpreflightのorigin / method / header、configured canonical host以外のHost |
| `rate_limit` | 共有rate limit（`SPEC-140` Part XIII、`SEC-ABU-019`） | `store_unavailable`（§24.1）と、Client IPを導出できない `503`（`SPEC-140` `SEC-API-031`。§24.1）と、request処理中にrate limitの構成（`SPEC-140` `SEC-ABU-010`）が欠けている場合の `503`（`SPEC-140` `SEC-ABU-031`）と、readinessでrate limit storeへ接続できない、またはscriptを実行できない場合（`SPEC-180` `INF-HLT-004`。§22.3）。`rejected`（`429`）は `ratelimit.decision.completed` だけで観測し、本eventを出さない |
| `webhook_signature` | Provider Webhookのsignature、timestamp tolerance、livemode（`SPEC-140` §31、§49、§50、§64、`SEC-PAY-005`〜`SEC-PAY-007`、`SEC-PAY-012`、`SEC-EML-012`〜`SEC-EML-015`） | signatureの欠落・不正（`400 WEBHOOK_SIGNATURE_INVALID`）、tolerance外、当該環境のStripe mode（`SPEC-180` §30）と一致しない `livemode`。Stripe Webhookでは、これらに加えて、signature検証の入力がraw bytesでない場合、signature検証の成功の後にpayloadをJSONとして読めない場合、signature検証の成功の後にEventがprovider eventの形（Event ID、`object=event`、type、created、booleanの `livemode`、`data.object`）を満たさない場合、signature検証の成功の後に、トップレベルの `account` が欠落・nullのいずれでもない場合（`SPEC-070` §8）。signatureの欠落・不正とtolerance外は §30.1 の集約に従い、それ以外は毎回出力する（`OBS-SEC-012`） |
| `qr_key` | QR keyとprotected token material（`SPEC-140` §55〜§57、`SEC-QR-006`、`SEC-QR-010`） | QR key unavailable、AEAD authentication failure、key rotation未完了によるQR display / rotation / scanのFail Closed |
| `security_configuration` | Security Configuration validation（`SPEC-140` §85、`SEC-ERR-005`、`SEC-DB-005`） | startup / readinessでの設定不正、required Secretの欠落、Browser / Data API向けroleのprivilege不備等によるnot Ready。readinessでは §22.3 のsecurity項目の失敗 |

**OBS-SEC-010:** `security.fail_closed.triggered` は §22.2 の `control_category` を必ず持つ。値は、operationを拒否した、または評価を完了できなかったSecurity Controlの値とし、次のとおり1つに決める。

1. Security Controlが判定して拒否した場合は、その判定を行ったcontrolの値とする。
2. `SPEC-140` §15 の手順2〜6のcontrol（`authentication`、`email_verification`、`business_profile`、`authorization`）が、その依存先（Auth service、JWKS、Business Database）の障害で評価を完了できない場合は、§15 の順で評価を完了できなかった最初の手順のcontrolの値とする。1回の読取りで複数の手順の情報を取得する実装でも、その読取りの失敗は、評価を完了できなかった最初の手順に帰属させる。
3. §15 の手順に含まれないcontrol（`request_origin`、`rate_limit`、`webhook_signature`、`qr_key`、`security_configuration`）は、判定による拒否か、その依存先（rate limit store、QR key material、Secret等）の障害かによらず、そのcontrolの値とする。§15 の手順より前に評価するcontrol（例: rate limitの段階1、`SPEC-140` §67.3）や、§15 の手順を持たないoperation（Public API、Webhook、startup / readiness）での失敗を、手順2の値に帰属させない。

障害であることは `failure_class`（例: `TEMPORARY_FAILURE`）と `error_code` で区別し、障害専用の `control_category` を作らない。

**OBS-SEC-011:** `security.fail_closed.triggered` の `operation_id` とmetric `r39x_security_fail_closed_total` の `operation` labelは同じ値とし、次のとおり決める。

1. §9.1 のOperation ID（`SPEC-110` の `API-*`、`SPEC-120` の `API-ADM-EML-*` と `API-WHK-EML-001`）または §9.1 の既存のinternal key（Worker、Reconciliation等）を持つoperationでは、その値とする。
2. 第1項のOperation IDを持つどのOperationにも一致しないHTTP request（未一致path、未対応method、Operation IDを持たない `SPEC-110` §23.1 の `/auth/*` へのrequest。例: Client IPを導出できない `503`、rate limit storeの `store_unavailable`、Originの拒否）では、`HTTP.UNMATCHED_ROUTE` とする。`/auth/*` のために別のinternal keyを作らない。
3. process起動時のSecurity Configuration validation（API、Worker）の失敗では `STARTUP.SECURITY_CONFIGURATION`（出力の形式は `OBS-SEC-014`）、readinessのsecurity項目とrate limit storeの失敗（§22.3）では `READINESS.SECURITY_CONFIGURATION` とする。Security Configuration validationに成功した後の起動の失敗は §22.5 の `process.startup.failed` で記録し、本eventを出さない。

`operation` labelを省略したり、空文字列・`unknown` 等の上記以外の値を使ったりしない。

**OBS-SEC-012:** `control_category=webhook_signature` の本eventのうち、signatureの欠落・不正とtimestamp tolerance外による拒否は、§30.1 の集約に従う。providerと拒否理由ごとの §30.1 の集約bucketで、最初の20件だけ個別の本eventを出力し、それを超えた拒否は個別に出力せず、§30.1 の `webhook.<provider>.rejection_aggregate` の `rejected_count` に含める。metric `r39x_security_fail_closed_total` は、個別の本eventを省いた拒否も含めて全件を数える（§30.1 の4。aggregationでありsamplingではない）。当該環境のStripe mode（`SPEC-180` §30）と一致しない `livemode` は、signature検証が成功した後の構成の不一致であり、§30.1 の集約の対象外として毎回本eventを出力する（`OBS-WHK-004`）。その本eventは `level=ERROR`、`result=REJECTED`、`failure_class=SECURITY_FAILURE` とする。signature検証が成功した後の構成の不一致は §17 の「Security Configuration invalid」（`ERROR`）に当たり、§17 の「ordinary authorization / CSRF / signature rejection」（`WARN`）には当たらない。§30.1 の2の個別の `WARN` は、集約の対象の拒否だけに適用する。

Stripe Webhookの次の拒否も、§30.1 の集約の対象外として毎回本eventを出力する。

1. signature検証の入力がraw bytesでない（`SPEC-110` `API-WHK-001` のBody。呼出し側の欠陥であり、signatureの評価を完了できない。`OBS-SEC-010` の3）: `level=ERROR`、`result=REJECTED`、`failure_class=null`、`error_code=UNEXPECTED_INTERNAL_ERROR`（§15）。
2. signature検証の成功の後に、payloadをJSONとして読めない: `level=ERROR`、`result=REJECTED`、`failure_class=SECURITY_FAILURE`、`error_code=WEBHOOK_EVENT_INVALID`。
3. signature検証の成功の後に、Eventがprovider eventの形（Event ID、`object=event`、type、created、booleanの `livemode`、`data.object`）を満たさない: 2と同じ値。`livemode` がbooleanでないEventは本項とし、当該環境のStripe modeと一致しない `livemode` としない。
4. signature検証の成功の後に、トップレベルの `account` が欠落・nullのいずれでもない（`SPEC-070` §8）: 2と同じ値。

2と3は、verified Event ID（`SPEC-140` `SEC-PAY-008`）を得られないEventを受け付けないWebhook検証のFail Closedである。signature検証の後の崩れはStripeのAPI versionやWebhook endpointの設定の変化を示し、`livemode` の不一致と同じく運用者の対応を要するため、`ERROR` とする（`OBS-WHK-004` の趣旨）。`WEBHOOK_EVENT_INVALID` はlogの `error_code` の値であり、`SPEC-110` の応答のerror codeではない。2・3・4と `livemode` の不一致の応答は `SPEC-110` §32 手順5（`400 WEBHOOK_SIGNATURE_INVALID`、Receiptなし）が定める。1の応答は本節で定めない。1つのEventが2・3・4と `livemode` の不一致のうち複数に当たる場合は、`SPEC-110` §32 手順5 の評価の順で最初に当たった条件の値で、本eventを1件だけ出力する。

**OBS-SEC-014:** process起動時のSecurity Configuration validationの失敗（`operation_id=STARTUP.SECURITY_CONFIGURATION`）の本eventは、次のとおり出力する。

1. API、Email Worker、Reconciliation Workerとも、1回の起動の失敗につき1件を、processの終了の前に1つのstructured log（§14）として出力する。loggerを組み立てられない場合（`APP_ENV` が不正な場合を含む）も省略しない。出力の失敗でprocessのexit code（`1`）を変えない。
2. §15 の必須項目を全て持つ。`environment` は、環境変数 `APP_ENV` と `EXPECTED_OBSERVABILITY_ENV`（`SPEC-180` §9）の値がどちらも §15 の4値のいずれかに完全に一致し、かつ互いに一致する場合だけ、その値とする。それ以外の場合は `null` とする（§15 の `environment` の例外。本eventのこの `operation_id` に限る）。値を推測・補完しない。
3. `actor_type` と `actor_ref` は、§19.2 のそのprocessの値とする（loggerを組み立てられない場合も同じ）。
4. `error_code` は出力しない。
5. 例外のmessage、stack、cause、設定の値、Secretの名前と値、接続先、URLを含めない（`OBS-LOG-002`、§49）。

§22.2 にない値を出力してはならない。新しいSecurity Controlの観測が必要な場合は、本節の改訂を先に行う。Last Administrator protection（§24 `OBS-AUTH-004`）は専用event `authorization.last_admin_protection.triggered` で観測し、本eventの対象に含めない。

### 22.3 Readiness failure classification

readiness（`SPEC-180` §40）の評価で失敗した項目は、次の表の区分に従い、1つのeventで記録する。本節は観測上の分類だけを定義し、readinessの項目、判定、Ready=falseの条件（`SPEC-180` §40、`INF-HLT-002`〜`INF-HLT-006`）を変えない。新しいmetric・alertは追加しない。本節のeventの `actor_type` と `actor_ref` は §19.2 に従う。

| 区分 | readinessの項目（`SPEC-180` §40） | event |
|---|---|---|
| security項目 | Commonの1（environment identity）、3（required Secret）、5（TLS）、10（security configuration）。API additionallyのうち、rate limit storeへの接続とscript実行を除く全項目（QR current key、allowed previous key set、Neon Auth issuer / audience / JWKS origin、Stripe / ZeptoMail webhook検証設定、rate limit configuration、`RATE_LIMIT_HMAC_KEY` と `TRUSTED_PROXY_HOPS`、`LIST_CURSOR_HMAC_KEY`）。Email Worker additionallyの全項目（ZeptoMail Send Mail tokenと `ZEPTOMAIL_API_BASE_URL`、限定Directory viewのcontract / read privilegeと元認証tableへの権限の不在）。Reconciliation Worker additionallyの全項目（Stripe reconciliation credential、QR keyring）。runtime roleの存在とprivilege（`SPEC-140` `SEC-DB-005`） | `security.fail_closed.triggered`（`control_category=security_configuration`、`operation_id=READINESS.SECURITY_CONFIGURATION`） |
| rate limit store | API additionallyのrate limit storeへの接続とscript実行（`SPEC-180` `INF-HLT-004`） | `security.fail_closed.triggered`（`control_category=rate_limit`、`operation_id=READINESS.SECURITY_CONFIGURATION`） |
| DB到達不能 | Commonの4（DB connectionの取得） | `db.availability.failed`（§23） |
| その他 | Commonの2（required configとZod validation。security configurationを除く）、6（`app` schema）、7（migration hash / schema。`INF-HLT-006`）、8（extension）、9（DB timezone）、上記以外のDB contractの検査（PostgreSQLのmajor version、connection budget、deployment marker等）、readiness検査自体の予期しない例外 | `health.readiness.failed` |

**OBS-SEC-013:** readinessの失敗は次のとおり記録する。

1. readinessの評価1回ごとに、失敗した項目ごとに1件出力する。同じ項目が失敗し続ける間も、評価ごとに出力する（APIの評価は背景のprobeで最大30秒間隔。`SPEC-180` `INF-HLT-005`）。
2. 失敗した項目は `error_code` で示す。値は `READINESS_` で始まる大文字のsource-controlledな有限値（例: `READINESS_TIMEZONE`、`READINESS_RATE_LIMIT_STORE`）とし、項目ごとに固定する。項目を特定できない例外は `error_code=UNEXPECTED_INTERNAL_ERROR`（§15）とする。例外のmessage、Secretの名前と値、接続先、SQLを含めない（`OBS-LOG-002`）。`security.fail_closed.triggered` で記録する項目も同じ規則に従う。
3. `health.readiness.failed` は `level=ERROR`、`result=FAILED` とし、`operation_id` を持たない（§9.1 のinternal keyを使わない。`READINESS.SECURITY_CONFIGURATION` は `security.fail_closed.triggered` だけで使う）。`failure_class` は §15 に従い、分類できない場合はnullとする。
4. security項目とrate limit storeの失敗を `health.readiness.failed` で記録せず、「その他」の項目とDB到達不能を `security.fail_closed.triggered` で記録しない。rate limit storeへの接続とscript実行の失敗は `rate_limit` とし、`security_configuration` にしない（`OBS-ALT-014` はsecurity configuration / Secret / keyの不備を対象とし、storeの到達不能は `OBS-ALT-042` と `OBS-ALT-043` の対象である）。storeの設定（接続情報、`RATE_LIMIT_HMAC_KEY` 等）の検証で検出した不正は、security項目（`security_configuration`）とする。

### 22.4 Worker host failure

`worker.host.failed` は、Worker process（Email Worker、Reconciliation Worker）のhostが、itemの処理の外で失敗したときに出力する。`actor_type` と `actor_ref` は §19.2 に従う。値は次の表に限る。

| `error_code` | 失敗 | `operation_id` |
|---|---|---|
| `JOB_FAILED` | jobの1回の実行が、itemの処理の外で例外により終わった | jobの §9.1 のinternal key（`operation_execution_id` は、その実行の値。第2項） |
| `TICK_FAILED` | schedulerの1回のtick（jobを起動するかどうかの判定）が失敗した | なし |
| `HEALTH_SERVER_FAILED` | health endpointのserverがlistenまたは応答に失敗した | なし |
| `SHUTDOWN_FAILED` | graceful shutdown（`SPEC-180` §17）の停止処理が例外で終わった | なし |

**OBS-REC-010:** Worker hostの失敗は次のとおり記録する。

1. `worker.host.failed` は `level=ERROR`、`result=FAILED` とし、`error_code` は上表の値に限る（§15 の `UNEXPECTED_INTERNAL_ERROR` の代わりに使う）。`failure_class` は分類できる場合だけ設定し、分類できない場合はnullとする。例外のmessage、stack、jobの入力を含めない（`OBS-LOG-002`）。
2. Worker hostは、jobを1回実行するたびに、その開始時に `operation_execution_id`（§9.2。UUIDv4）を生成してjobへ渡す。jobは、その実行で出力するrun単位のevent（`reconciliation.run.started`、`reconciliation.run.completed`）に同じ値を使い、`JOB_FAILED` も同じ値を持つ。これにより、失敗した実行をrunの開始のeventと結び付ける。itemの処理の `operation_execution_id` は、これまでどおりitemごとに生成する（§9.2）。新しい相関IDは追加せず、§15 の `operation_execution_id` の要件の例外も設けない。
3. 停止のdeadline（`SPEC-180` §17）の超過は、本eventではなく §22 の `reliability.timeout.occurred` で記録する（`operation_id` なし、`duration_ms` は停止の開始からの経過時間）。
4. readiness検査の失敗と例外は §22.3 で記録し、本eventを出さない。
5. itemの処理の失敗は、そのitemのevent（`reconciliation.item.completed`、`email.delivery.provider_call` 等）で記録し、本eventを出さない。
6. Worker hostの失敗はSecurity Controlの失敗ではないため、`security.fail_closed.triggered` を出さない。

### 22.5 Process startup failure

`process.startup.failed` は、API、Email Worker、Reconciliation Workerのprocessが、起動時のSecurity Configuration validation（`OBS-SEC-011` の3）に成功した後、HTTP requestまたはjobの受付を始める前に失敗して終了するときに出力する。例: route registryの検査（`SPEC-170` `TST-RLM-007`、`SPEC-110` §23.1 の許可表との照合）の失敗、rate limit storeのadapterやtoken verifierの初期化の失敗、APIのHTTP serverのlistenの失敗。本節は観測上の分類だけを定義し、起動の手順、readiness、exit codeを変えない（`SPEC-180` §15、§40、§41）。

**OBS-REC-011:** processの起動の失敗は次のとおり記録する。

1. 本eventは `level=ERROR`、`result=FAILED`、`is_retry=false`、`failure_class=null` とする。起動の失敗はoperationではないため、`operation_id`、`operation_execution_id`、`request_id` は `null` とし、§9.1 のinternal keyを使わない（§15 の「operation終了eventでは必ず分類する」は適用しない）。
2. `error_code` は、`STARTUP_` で始まる大文字のsource-controlledな有限値とし、起動の手順ごとに固定する（例: `STARTUP_ROUTE_REGISTRY`、`STARTUP_RATE_LIMIT_STORE_ADAPTER`、`STARTUP_TOKEN_VERIFIER`、`STARTUP_HTTP_LISTEN`）。失敗した手順を特定できない例外は `error_code=UNEXPECTED_INTERNAL_ERROR`（§15）とする。
3. `environment` は、起動時のSecurity Configuration validationが検証した値（`SPEC-180` §9 の `APP_ENV`）とする。環境の検証より前に起きる失敗は、例外の種類によらず全てSecurity Configuration validationの失敗とし（`OBS-SEC-011` の3、`OBS-SEC-014`）、本eventを出さない。
4. `actor_type` と `actor_ref` は、§19.2 のそのprocessの値とする。
5. 1回の起動の失敗につき1件を、processの終了の前に出力する。出力の失敗でprocessのexit code（`1`）を変えない。
6. 例外のmessage、stack、cause、設定の値、Secretの名前と値、接続先、URLを含めない（`OBS-LOG-002`、§49）。unexpected internal errorであっても、§18 のrestricted error datasetへstack traceを保存しない。例外を、stack traceを出力するruntimeの既定の処理（未捕捉の例外の処理等）に渡さない。
7. Security Configuration validationの失敗（`security.fail_closed.triggered`。`OBS-SEC-011` の3）、readinessの失敗（§22.3。processは終了しない）、Worker hostの開始後の失敗（§22.4。Workerのhealth serverのlistenの失敗は `HEALTH_SERVER_FAILED`）では本eventを出さない。本eventの対象はSecurity Controlの失敗ではないため、`security.fail_closed.triggered` を出さず、metric `r39x_security_fail_closed_total` を増やさない。
8. 新しいmetric・alertは追加しない（起動に失敗したprocessはmetricのexportの前に終了しうる）。
9. HTTP requestまたはjobの受付を始めた後のprocessの予期しない終了（未捕捉の例外等）は、本eventの対象としない。

## 23. Database observability

Canonical Database events:

```text
db.pool.acquire.completed
db.statement.completed
db.transaction.completed
db.transaction.retry_scheduled
db.lock_wait.completed
db.constraint_loser.completed
db.availability.failed
db.migration.failed
```

Required semantics:

- pool acquisition duration and acquisition timeout
- active and waiting connection aggregate where the runtime/driver can expose it
- stable `query_name`, never raw SQL as the primary identifier
- statement duration
- transaction duration
- lock wait duration
- SQLSTATE `40001`
- SQLSTATE `40P01`
- SQLSTATE `55P03` (lock timeout)
- known constraint loser (`23505`, `23P01`, named constraint)
- statement timeout / lock timeout / pool timeout
- transaction retry attempt and exhaustion
- runtime DB unavailable distinct from migration failure

Canonical `query_name` uses a stable repository operation key, examples:

```text
orders.find_owner_detail
orders.lock_for_confirmation
checkout_attempts.find_unknown
role_assignments.revoke_active
entry_tickets.consume
karaoke_holds.acquire
karaoke_holds.expire
goods_inventory.lock_for_adjustment
email_jobs.claim_ready
consistency_reviews.find_unresolved
```

`query_name` MUST be source-controlled, bounded, and not generated from SQL text.

**OBS-DB-001:** Production logs MUST NOT unconditionally record SQL text, bind parameters, connection strings, or ORM object dumps.

**OBS-DB-002:** SQLSTATE MAY be logged because it is a bounded technical code, but raw database error detail/hint/context is not a normal log field.

**OBS-DB-003:** `40001` / `40P01` / `55P03` (lock timeout) MUST be separately countable from constraint losers and from DB unavailability. A lock-timeout retry MUST be observable as a transaction retry (`r39x_db_transaction_retries_total`), and its exhaustion as retry exhaustion rather than as a statement timeout.

**OBS-DB-004:** A commit acknowledgement loss classified by `SPEC-150` as result unknown MUST emit `reliability.unknown_result.opened`, not merely `db.transaction.failed`.

## 24. Authentication / Authorization observability

Canonical events:

```text
auth.verification.completed
auth.jwks_refresh.completed
auth.email_verified_resolution.completed
auth.business_profile_resolution.completed
authorization.role_resolution.completed
authorization.decision.completed
authorization.last_admin_protection.triggered
auth.emergency_admin_recovery.completed
```

At minimum, the following safe reason codes MUST be observable:

```text
AUTHENTICATION_REQUIRED
INVALID_CREDENTIAL
EXPIRED_CREDENTIAL
AUTH_SERVICE_UNAVAILABLE
JWKS_REFRESH_FAILED
EMAIL_VERIFIED_STATE_UNAVAILABLE
BUSINESS_PROFILE_UNRESOLVED
BUSINESS_PROFILE_INCONSISTENT
ROLE_RESOLUTION_UNAVAILABLE
AUTHORIZATION_DENIED
CAPABILITY_DENIED
OWNERSHIP_MISMATCH
LAST_ADMINISTRATOR_PROTECTION
EMERGENCY_ADMIN_RECOVERY
```

Rules:

**OBS-AUTH-001:** Token contents, full JWT payload, Cookie, Email, Password, reset/verification token MUST NOT be logged.

**OBS-AUTH-002:** Public-facing authentication failure logs MUST not distinguish account existence in a way that enables enumeration. Internal `error_code` MAY distinguish infrastructure failure from invalid credential only when the upstream authority already safely knows that distinction.

**OBS-AUTH-003:** Ownership mismatch uses the same owner-safe external response semantics as `SPEC-110`; internal logs MAY use `OWNERSHIP_MISMATCH` with actor/target safe refs when those refs are already authorized to the server process.

**OBS-AUTH-004:** Last Administrator protection activation is both an Application Security Event and an Audit Event for the authenticated privileged attempt.

**OBS-AUTH-005:** Emergency Administrator recovery MUST use `INFRASTRUCTURE_OPERATOR`, `RECOVERY.ADMIN_BOOTSTRAP`, a Recovery Execution ID, and a required Audit Event; it MUST NOT masquerade as a normal Administrator UI request.

### 24.1 Rate limit observability

rate limitのcontrol semanticsは `SPEC-140` Part XIII、store障害時のReliability behaviorは `SPEC-150` §58.1 が定義する。本節は観測だけを定義する。

Canonical event:

```text
ratelimit.decision.completed
```

| Field | 内容 |
|---|---|
| `class_id` | 実際に判定したClass ID（`SPEC-140` §68。有限集合）。Authentication-failure guardの判定では、routeのclassではなくguardのClass ID（`auth_failure_guard_attendee` / `auth_failure_guard_operator`）。署名検証の制限枠による拒否（`SPEC-140` `SEC-ABU-033`）と、段階1のguard counter読取りでstoreに到達できない `store_unavailable` も、guardのClass IDで記録する。`store_unavailable` の `class_id` は、評価しようとしたruleを持つclassである（段階1・段階2・段階3の評価はrouteのclass、guardの評価と読取りはguardのClass ID）。Client IPを導出できない `503`（`SPEC-140` `SEC-API-031`）は、routeのclass（未一致pathと未対応methodは `public_read`）で記録する。この `503` はstoreの判定ではなく、storeが正常でも起きるため、`ratelimit.decision.completed`（`result=FAILED`、`error_code=TEMPORARY_UNAVAILABLE`、`rule_category` なし）と `security.fail_closed.triggered`（`control_category=rate_limit`。§22.2）を出力し、metric `r39x_rate_limit_decisions_total` には数えない（`store_unavailable` として数えると `OBS-ALT-041` が誤発火するため。設計判断。`OBS-SEC-009` の例外）。新しいlabel値は追加しない。metricの `class_id` と同じ値とする |
| `result` | 共通の `result` enum（§15。`SUCCESS\|REJECTED\|FAILED\|PENDING\|NOOP`）。`rejected` → `REJECTED`、`store_unavailable` → `FAILED`。`allowed` は本eventを出力しない |
| `error_code` | `rejected` → `RATE_LIMIT_EXCEEDED`、`store_unavailable` → `TEMPORARY_UNAVAILABLE` |
| `rule_category` | `burst` / `sustained` / `resource` / `global` / `guard` / `concurrency`（`rejected`時の該当categoryのうち最初のもの）。対応: `burst` は10秒windowのburst rule、`sustained` は60秒windowのsustained ruleと、§68「Additional」列の `IP N/min`（`self_read`、`staff_checkin` のIP上限。windowが60秒）、`resource` は段階3のresource / QR digest / target rule（`per offering/resource`、`per Ticket` 等）と、`auth_form_proxy` の (IP, 正規化identifier) の組のrule（段階1b。`SEC-ABU-024`）、`global` は `public_read` とWebhook classのglobal rule、`guard` はAuthentication-failure guardのlimit到達による `429`（`SEC-ABU-021`）、`concurrency` はprocess-localの資源上限による拒否で、`auth_form_proxy` のbody読取りslot（`SEC-ABU-031`）と、署名検証の制限枠（process全体またはIPごとのbucketが空の場合と、IPごとのbucketの保持数が上限の場合。`SEC-ABU-033`）である。`concurrency` はstoreを呼ばない |
| `operation_id` | `SPEC-110` のOperation ID（Operation IDを持たないrouteは省略） |
| `actor_type` / `actor_ref` | §19。評価の段階が持つ情報だけで決める（`SPEC-110` §24.1。rate limitのためにDBを参照して決めてはならない）。**段階1、Authentication-failure guardの判定（署名検証の制限枠による拒否を含む）、およびWebhook classの判定（署名検証の前後とも）:** `GUEST`（`actor_ref=null`）。guardは検証に失敗したrequestに対する判定であり、認証済みのPrincipalが存在しない。**段階2（token検証の成功後、Principal / Business Profileの解決の前）:** `AUTHENTICATED_USER` と、検証済みAuth Subjectの§11 `r39x/obs/v1/auth-subject` fingerprint（§19.1）。Roleは未解決なので、`STAFF` / `ADMINISTRATOR` やBusiness Profile Public Referenceを推測して設定しない（`OBS-COR-010`）。**段階3（認可確認の成功後）:** 解決済みのActor Typeと許可されたBusiness Profile Public Reference |
| `retry_after_seconds` | `rejected`時のみ |

段階1のguard counter読取り（`SEC-ABU-021`）は判定ではなく、`ratelimit.decision.completed` も `r39x_rate_limit_decisions_total` も出さない（`allowed` にも数えない）。ただし、読取りでstoreに到達できない場合は `store_unavailable` として数える（requestは `503`）。guardの判定は、構造検査または署名検証に失敗したrequestについて、guardの評価1回につき1件を数える（limit内で記録した場合は `allowed`、limitに達していて `429` の場合は `rejected`）。同時検証slotを取得できず制限枠へ回ること自体は判定ではない（制限枠が尽きて拒否した場合だけ、`concurrency` の `rejected` として数える）。

`ratelimit.decision.completed` は `rejected` と `store_unavailable` のときに出力する。`allowed` はmetricだけで観測し、request単位のlogを出さない。`store_unavailable` の場合と、Client IPを導出できない `503`（`SPEC-140` `SEC-API-031`）の場合は、`security.fail_closed.triggered`（`control_category=rate_limit`。§22.2）も出力する。

**OBS-SEC-007:** counter key、IP、Auth Subject、Email、QR digest、resource referenceをlog field、metric label、trace attributeに出さない。
**OBS-SEC-008:** `store_unavailable`（`FAILED` / `TEMPORARY_UNAVAILABLE`）は `rejected`（`REJECTED` / `RATE_LIMIT_EXCEEDED`）と別の結果として観測し、sampling dropしない。metric `r39x_rate_limit_decisions_total` の `result` label（`allowed` / `rejected` / `store_unavailable`）は本eventの共通 `result` とは別の有限集合である。
**OBS-SEC-009:** 判定は `r39x_rate_limit_decisions_total` で全件数える（storeを評価していない、Client IPを導出できない `503` を除く。§24.1）。log出力を省略した `allowed` もmetricには含める。

## 25. Stripe / Payment / Refund observability

Canonical events:

```text
payment.order.purchase_started
payment.checkout.attempt_created
payment.checkout.provider_call
payment.checkout.binding_completed
payment.webhook.received
payment.webhook.processing_completed
payment.confirmation.completed
payment.order.review_required
refund.request.created
refund.provider_call
refund.reconciliation.completed
```

Required observations:

- Checkout Attempt creation and `public_ref`
- same-key Checkout create retry
- Checkout Result Unknown open/age/resolve
- Active Checkout Binding establishment
- Stripe Webhook receipt and verified Event ID
- duplicate verified webhook
- Payment Binding unresolved
- amount / currency mismatch
- Business Confirmation success
- Business Confirmation retry/failure
- Order `REVIEW_REQUIRED`
- Refund request / Provider call / Provider Result Unknown
- Refund success / definitive failure / review
- scheduled reconciliation and manual recovery

**OBS-PAY-001:** `stripe_checkout_session_id`, `stripe_payment_intent_id`, `stripe_charge_id`, `stripe_event_id`, and `stripe_refund_id` MAY appear in restricted Application Log/Audit records when present in canonical DB records. They MUST NOT be metric labels or normal external alert payload fields.

**OBS-PAY-002:** Card data, CVC, Payment Method secret, Stripe Secret, raw webhook body and full Stripe object MUST never be emitted.

**OBS-PAY-003:** Amount/currency mismatch MUST emit `CONSISTENCY_FAILURE` and the safe expected/observed amount+currency values MAY be stored because they are business values, not card data. Raw Stripe payload is still forbidden.

**OBS-PAY-004:** Checkout/Refund Result Unknown age MUST be derived from existing canonical timestamps; Observability MUST NOT create a new timeout semantic.

**OBS-PAY-005:** Refund Provider success and downstream Domain cancellation status MUST be represented separately so incident investigation can determine whether money was returned while entitlement cleanup remained incomplete.

**OBS-PAY-010:** StripeのCheckout SessionとRefundの照会（retrieve。reconciliation等がProvider Authorityの現在の状態を読む呼出し）は、作成と同じeventで記録する。Checkout Sessionの照会は `payment.checkout.provider_call`、Refundの照会は `refund.provider_call` とし、呼出し1回につき1件（成功を含む）出力する。`provider=STRIPE`、`operation_id` は照会を呼び出したoperationの値（reconciliationでは §9.1 のinternal key）、`level` は本ruleの次の段落、`failure_class` は `SPEC-150` の分類に従う。応答の形が期待と一致しない場合も、照会の失敗として本eventで記録する。照会の失敗はSecurity Controlの失敗ではないため、`security.fail_closed.triggered` を出さない。照会のために新しいevent名や項目を追加しない。

StripeのCheckout Sessionの失効（expire。`SPEC-150` `REL-PAY-016` の支払可能性の終了）も、作成・照会と同じ `payment.checkout.provider_call` で記録し、呼出し1回につき1件（成功を含む）出力する。`provider`・`operation_id` は照会と同じとし、`failure_class` は `REL-PAY-016` の失効の分類（timeout・応答の喪失・`5xx`・同じkeyの処理中を示す `409` は `UNKNOWN_RESULT`、`429` と送信前に失敗したことが明らかな接続の失敗は `TEMPORARY_FAILURE`、その他の `4xx` は `PERMANENT_FAILURE`）に従う。Sessionが `open` でないことによる拒否も、失効の失敗として本eventで記録し（`PERMANENT_FAILURE`）、`security.fail_closed.triggered` を出さない。Stripe idempotency keyはrawで出力せず、出力する場合は §11 の `provider_idempotency_fp` に限る。応答のbody（full Stripe object）は出力しない（`OBS-PAY-002`）。失効のために新しいevent名や項目を追加しない（`UCR-150-010`）。

Stripeの `payment.checkout.provider_call` と `refund.provider_call`（作成と照会、Checkout Sessionの失効）の `level` は、呼出し1回の結果により次のとおりとする。§17 の表にProviderの呼出しが恒久的に失敗した場合の行がないため、本ruleで定める。

- 成功: `INFO`。
- `failure_class` が `TEMPORARY_FAILURE`、`UNKNOWN_RESULT`、`PERMANENT_FAILURE` の失敗: `WARN`。
- 分類できないunexpected internal exception（§15 の `error_code=UNEXPECTED_INTERNAL_ERROR`）: `ERROR`。

本eventは呼出し1回の結果であり、最終結果ではない。retry budgetの尽きは `reliability.retry.exhausted`（§22）、Reviewへの移行はReviewのevent（§22.1 の `consistency_review.lifecycle.changed`、§25 の `payment.order.review_required` 等）で記録し、本eventのlevelを上げない。credentialの不備のうち、構成から検出できるもの（required Secretの欠落、Reconciliation WorkerのStripe reconciliation credentialの欠落）は §22.3 のreadinessのsecurity項目で記録する。readinessはStripeへのlive network requestを必須にしない（`SPEC-180` `INF-HLT-003`）ため、Stripeが実行時にcredentialを拒否した場合（失効・権限不足による401・403等）をreadinessが検出することは保証されない。この場合は本eventの `failure_class=PERMANENT_FAILURE`（`WARN`）とmetric `r39x_provider_calls_total`（§42）で観測し、本eventのlevelを上げない。§47 の `OBS-ALT-006` は `TEMPORARY_FAILURE` と `UNKNOWN_RESULT` だけを対象とし、この場合を知らせるalertは本文にない。

### 25.1 Purchase start correlation

`payment.order.purchase_started` は、購入開始Operation（`SPEC-110` §28の `API-PUR-CART-001`、`API-PUR-ENTRY-001`、`API-PUR-GDS-001`、`API-PUR-KRK-001`。Transaction Aを持たない `API-PUR-ELG-001` を除く）の要求と、その要求の結果として示すOrderを結び付ける（§56.1 の1）。Transaction AでOrderが確定した後にCheckoutの開始が失敗する（例: `424 STRIPE_TEMPORARY_FAILURE`）と、OrderはDBに残る。Checkout Attemptを作る前に終わる場合（Orderがterminalである、Karaokeの支払期限を満たさない、DB障害、processの停止など）は、Checkout側のevent（`payment.checkout.attempt_created`・`payment.checkout.provider_call`）が出ない。また、Checkout側のeventのtargetは `CHECKOUT_ATTEMPT` であり、OrderとはDBを経由しないと結び付かない。本eventにより、OrderのPublic Referenceから、そのOrderを示した購入開始の要求を特定できる。Orderの確定から記録までの間にprocessが停止する窓は、確定から完了logまでの間から、確定から本eventの出力までの間に狭まるが、なくならない。log sinkの喪失（§52・§53）も残る。

本eventに固有の項目は次の表だけである。§15の共通項目には加えず、他のeventでは出力しない（§14、§49）。

| Field | Type | Required | Rule |
|---|---|---:|---|
| `purchase_start_outcome` | `CREATED\|REPLAY\|CONVERGED` | Yes（本eventだけ） | `OBS-PAY-009` |

**OBS-PAY-006:** 購入開始Operationは、Transaction A（`SPEC-110` §28・§29）の結果がOrderを示す場合に、本eventを要求ごとに1件出力する。Orderを示す結果は、新規作成、replay（`SPEC-110` §18.1）、既存Orderへの収束（`SPEC-110` §52）の3つである。出力の時点は、Transaction AのCOMMITの成功を確認した後（書込みを伴わない場合はTransaction Aの終了後）とし、Transactionの中では出力しない。また、後続のどの処理（`SPEC-110` §29の手順1以降、Karaokeの支払期限の検証を含む）よりも前に出力する。Orderを示さない結果（不成立。Cartの `item_failures` を含む。`409 IDEMPOTENCY_KEY_REUSED`、DB障害、COMMIT不明）では出力しない。

**OBS-PAY-007:** 本eventは、§15の共通項目と、上の表の `purchase_start_outcome`（`OBS-PAY-009`）だけを使う。共通項目の値は次のとおりとする。表にない§15の任意項目のうち、event単位の項目（`transport_idempotency_fp`、`error_code`、`duration_ms`、`attempt_number`、Provider・HTTP・DBの項目、`consistency_review_ref`、`recovery_execution_id` など）は出力しない。process単位の `deployment_ref` は、他のeventと同じく出力してよい。

| Field | Value |
|---|---|
| `level` / `result` / `failure_class` | `INFO` / `SUCCESS` / `SUCCESS` |
| `target_type` / `target_ref` | `ORDER` / OrderのPublic Reference（§20） |
| `business_cause_ref` | Orderの `purchase_cause_key`（`SPEC-100` §16。canonical lowercase UUID） |
| `request_id` / `operation_id` / `operation_execution_id` | 当該要求の値（§8、§9）。`operation_execution_id` は当該要求のoperationのもの |
| `actor_type` / `actor_ref` | 認可確認の後の解決済みのActor（§19） |
| `is_retry` | `false`。本eventは要求単位であり、Transaction Aの内部retryの後のCOMMITでも、Clientの再送（replay）でも `false` とする |

`purchase_cause_key` は、serverが導出して永続化するBusiness CauseのUUIDである。APIの入力にならず、replayの手段にもならないため、§10のsafeな既存UUIDとして記録する。新規作成・replay・既存Orderへの収束の区別は `purchase_start_outcome` で記録する。Order・Idempotency記録（`SPEC-100` §16・§43.1）は、要求ごとの結果の区分も `request_id` も持たず、replayは元の記録を共有するため、事後にDBから各要求の区分を確定できない。Checkout Attempt、Stripe Checkout Session ID、Checkout URL、明細、数量、金額、Idempotency-Keyのraw値、key digestとrequest digest（`SPEC-110` `API-IDM-005`）を含めない。

**OBS-PAY-008:** 本eventはoperation終了eventではなく、`http.request.completed` を置き換えない。§21の組は、`request_id` / `operation_execution_id` で本eventと結合して得る。§48の区分にかかわらず、本eventはreplayと既存Orderへの収束を含めてsamplingしない。本eventの書込みが失敗しても、購入開始の応答とCheckoutの開始を変えない。Orderは確定済みであり、logの失敗でBusiness invariantを弱めない（§59 項目62）。

**OBS-PAY-009:** `purchase_start_outcome` は、当該要求の処理の中で得たTransaction Aの結果（`OBS-PAY-006` の3つ。`SPEC-110` §50の既知の重複による収束を含む）で決め、要求の後の推測や調査では決めない。

| Value | 条件 |
|---|---|
| `CREATED` | 当該要求のTransaction AがOrderを作成し、COMMITの成功を確認した |
| `REPLAY` | 同じPrincipal・Operation・Idempotency-Key・request digestの有効なIdempotency記録により、記録済みのOrderを示した（`SPEC-110` §18.1） |
| `CONVERGED` | 有効なIdempotency記録はなく、同じBusiness Cause（`purchase_cause_key`）の既存Orderへ収束した（`SPEC-110` §52。例: 記録の期限切れ・喪失の後の再送（`SPEC-110` `API-IDM-010`）） |

`purchase_start_outcome` は `result` / `failure_class` を変えない（いずれの値でも `SUCCESS` / `SUCCESS`）。

## 26. Ticket / QR / Check-in observability

Canonical events:

```text
ticket.issuance.completed
qr.provisioning.completed
qr.rotation.completed
qr.migration.completed
qr.validation.completed
checkin.entry.completed
checkin.karaoke.completed
ticket.consistency_check.completed
```

Required observations:

- Ticket issuance and duplicate issuance prevention/convergence
- initial QR provision
- QR rotation and key version
- QR cryptographic migration
- decrypt authentication failure / digest inconsistency / key unavailable
- malformed / wrong-purpose / revoked QR
- Entry / Karaoke Check-in
- already-used / duplicate scan
- parallel conflict loser
- response-loss convergence to existing Check-in
- Ticket / Check-in inconsistency and Consistency Review

**OBS-TQR-001:** Raw QR payload, raw QR token, decrypted token material, QR digest input, QR HMAC input MUST NOT appear in log, Audit Event, Metric label, alert payload or dashboard.

**OBS-TQR-002:** QR token hash/digest stored for security validation MUST NOT be repurposed as an observability correlation identifier. Ticket Public Reference and QR key version are sufficient.

**OBS-TQR-003:** `qr.validation.completed` logs outcome category only, such as `VALID`, `MALFORMED`, `WRONG_PURPOSE`, `TOKEN_REVOKED`, `ALREADY_USED`, `KEY_UNAVAILABLE`; it MUST NOT echo scanner input.

**OBS-TQR-004:** Check-in winner and conflict loser MUST share the Ticket Public Reference and check-in type, while only the winner is associated with the committed Check-in result. A loser MUST not be counted as a second successful Check-in.

**OBS-TQR-005:** QR key unavailable / cryptographic inconsistency MUST emit `SECURITY_FAILURE` or `CONSISTENCY_FAILURE` according to `SPEC-150` and be unsampled.

## 27. Karaoke observability

Canonical events:

```text
karaoke.slot_generation.completed
karaoke.hold.completed
karaoke.hold.expiry_completed
karaoke.reservation.confirmation_completed
karaoke.reservation.cancellation_completed
karaoke.checkin_window.rejected
karaoke.consistency_check.completed
```

Required observations:

- Slot generation, reused exact candidates, duplicate/exclusion conflict
- Hold acquired / conflict loser / expired / released
- stuck Hold and payment-uncertain Hold
- late payment and resource reuse conflict
- Reservation confirmation
- Reservation cancellation
- canceled Reservation with Slot remaining `SOLD`
- Karaoke Ticket mismatch
- normal check-in window violation
- Consistency Review

**OBS-KRK-001:** Slot/Hold/Reservation Public References are log/audit correlation fields only and MUST NOT be metric labels.

**OBS-KRK-002:** A canceled Reservation whose Slot correctly remains `SOLD` is a normal success and MUST NOT be flagged as inventory leakage.

**OBS-KRK-003:** A normal Hold conflict loser is INFO and contributes to a bounded outcome metric; it is not itself a paging alert.

## 28. Goods observability

Canonical events:

```text
goods.allocation.completed
goods.inventory_reservation.completed
goods.allocation_release.completed
goods.purchase_confirmation.completed
goods.inventory_consistency.completed
goods.inventory_adjustment.completed
goods.handoff.completed
```

Required observations:

- Goods Allocation / inventory reservation / release
- purchase confirmation
- inventory counter mismatch
- authorized inventory adjustment
- Handoff completion
- duplicate / parallel Handoff convergence
- response loss convergence
- `VOID` / non-fulfillable conflict
- Refund financial result distinct from Goods lifecycle
- Consistency Review

**OBS-GDS-001:** Goods Public Reference, Customer ref, Order ref MUST NOT be Metric labels.

**OBS-GDS-002:** Inventory adjustment Audit Event MUST preserve safe before/after counters and adjustment reason code, but MUST NOT store a full row JSON snapshot.

**OBS-GDS-003:** Handoff idempotent replay that returns existing completion is `SUCCESS`/`NOOP` semantic and MUST not increment the successful-completion business effect twice.

### 28.1 Inventory adjustment reason code

The existing authorized Administrator inventory-capacity adjustment operation (`SPEC-110 API-ADM-GDS-005`, required Capability `goods_inventory.manage`) has exactly one canonical reason code:

```text
ADMINISTRATIVE_CAPACITY_ADJUSTMENT
```

**OBS-GDS-004:** For `API-ADM-GDS-005`, the server MUST derive `reason_code = ADMINISTRATIVE_CAPACITY_ADJUSTMENT` and persist it in the same-transaction Audit Event together with the existing safe before/after counters and signed adjustment quantity required by `OBS-GDS-002` / §35 / §37. It MUST NOT be a client-supplied field, a client-selectable enum, or free text.

**OBS-GDS-005:** `ADMINISTRATIVE_CAPACITY_ADJUSTMENT` is the only reason code defined for `API-ADM-GDS-005`. This rule MUST NOT add a business purpose, Capability, Domain State, UI control, or API field, and MUST NOT define additional reason values for future cases; any such value requires its own Canonical owner change.

## 29. Notification / ZeptoMail observability

Canonical events:

```text
notification.request.generated
notification.request.missing_detected
email.job.state_changed
email.job.claim_expired
email.delivery.attempt_created
email.delivery.recipient_resolution_completed
email.delivery.render_completed
email.delivery.provider_call
email.unknown.review_warning
email.provider_acceptance.completed
webhook.zeptomail.received
webhook.zeptomail.processing_completed
notification.state_changed
notification.manual_retry.completed
notification.manual_reconciliation.completed
```

Required observations:

- Notification Request generation / missing generation detection / repair
- Email Job `READY` / `CLAIMED` / `UNKNOWN_RESULT` / `BLOCKED` / `CLOSED`
- claim expiry
- Delivery Attempt and attempt number
- recipient resolution failure
- rendering failure
- ZeptoMail rate limit応答
- ZeptoMail 5xx
- network timeout / reset
- Provider Acceptance and `request_id`（`provider_message_id`）
- verified ZeptoMail webhook and `webhook_request_id`
- `mailagent_key` mismatch（`SPEC-120` `EML-WHK-002`）
- unmatched webhook
- Unknown Result age
- Unknown Result reconciliation probe（webhook。再送しない）
- 22-hour reconciliation limit approach / exceedance without redefining it（`SPEC-120` §25.1）; `email.unknown.review_warning` uses bounded `review_state=APPROACHING|EXCEEDED`
- Notification `SENT` / `FAILED_RETRYABLE` / `CANCELED`
- manual retry / manual reconciliation

**OBS-EML-001:** Recipient Email full value MUST NOT appear in normal logs, Metrics, normal alerts or dashboards.

**OBS-EML-002:** Admin-facing incident correlation MAY use the Notification Request, Email Delivery Job and Delivery Attempt Public References plus masked Email produced by the `SPEC-140` masking algorithm. The masked Email MUST NOT be a metric label.

**OBS-EML-003:** ZeptoMail Provider Correlation Key is logged only via `provider_idempotency_fp`（domain `zeptomail-correlation`）and the key semantics from `SPEC-120` §25 are preserved.

**OBS-EML-004:** `UNKNOWN_RESULT` MUST preserve the same Delivery Attempt and key fingerprint. A new Attempt is not created by Observability.

**OBS-EML-005:** Reconciliation-limit warning MUST use age derived from `provider_called_at`; it does not alter the 22-hour reconciliation limit（`SPEC-120` §25.1）or `SPEC-150` worker cadence.

## 30. Webhook observability

Stripe and ZeptoMail share the following event semantics:

```text
webhook.<provider>.received
webhook.<provider>.signature_verified
webhook.<provider>.duplicate
webhook.<provider>.processing_completed
webhook.<provider>.permanent_rejection
webhook.<provider>.correlation_failed
```

Required fields for verified requests:

- provider
- provider event reference
- request ID / operation execution ID
- event type (bounded provider event name)
- duplicate boolean / result
- processing duration
- processing result
- safe rejection reason including `SIGNATURE_INVALID|TIMESTAMP_REJECTED|REPLAY_REJECTED` where upstream verification can distinguish it without trusting payload content
- safe correlation target
- failure class / safe error code
- for Stripe, the verifying secret slot `signature_secret_slot` (`CURRENT|PREVIOUS`; `OBS-WHK-005`)

For signature failure, `provider_event_ref` is not trusted and MUST NOT be copied from the unverified body/header as an authoritative identifier.

**OBS-WHK-001:** Signature value, signing secret and raw body MUST never be logged.

**OBS-WHK-002:** Verified duplicate receipt is observable but MUST not re-run Business effect.

**OBS-WHK-003:** Handler DB failure / timeout / retry / final processed / ignored / permanently inconsistent outcomes MUST be distinct.

### 30.1 Invalid webhook traffic aggregation

To prevent attack traffic from producing unbounded logs while preserving security signal:

1. Every rejection that this section aggregates (a missing or invalid signature, or a timestamp outside the tolerance; `OBS-SEC-012`) increments `r39x_webhook_receipts_total{provider,result="signature_rejected"}`. A Stripe rejection that `OBS-SEC-012` records but does not aggregate uses `event_rejected` instead (`OBS-WHK-008`).
2. Per provider + rejection reason, the first **20** rejected requests in each rolling 1-minute local aggregation bucket emit individual `WARN` security events.
3. Further rejected requests in that bucket do not emit individual event records; instead one `webhook.<provider>.rejection_aggregate` event is emitted at bucket close with `rejected_count`.
4. This is **aggregation, not sampling**. Counts are preserved in Metrics and the aggregate event.
5. Raw source IP is not logged. If source correlation is needed, security-only `network_source_fp` MAY use §11 HMAC with `r39x/obs/v1/network-source`; it is retained under Security Log policy and never used as a Metric label.

**OBS-WHK-004:** Aggregation MUST not suppress a transition to Security Configuration invalid, required Secret unavailable, or a verified event that reaches `CONSISTENCY_FAILURE`.

**OBS-WHK-005:** Every `webhook.stripe.*` event of a request whose signature was verified, and the `security.fail_closed.triggered` of a rejection after signature verification (`OBS-SEC-012` items 2 to 4 and the `livemode` mismatch), carries `signature_secret_slot`: `CURRENT` when `STRIPE_WEBHOOK_SECRET` verified the request and `PREVIOUS` when `STRIPE_WEBHOOK_SECRET_PREVIOUS` did (`SPEC-180` §30.2). It is the internal metadata of `SPEC-140` §46.1. It is not stored in `app.webhook_receipts` (neither a column nor `canonical_snapshot`) and is not a Metric label. A request whose signature was not verified does not carry it. Neither secret, nor any value derived from it, is logged (`OBS-WHK-001`).

### 30.2 Stripe webhook event fields

本節は、`webhook.stripe.signature_verified`・`received`・`duplicate`・`processing_completed`・`correlation_failed` の5つのevent（本節では「Stripeの処理event」という）の項目と値を定める（`UCR-160-009`）。`webhook.stripe.rejection_aggregate` は、署名検証に失敗した複数のrequestの集約で、検証済みのEvent ID・Event type・署名Secretのslotを持たないため、本節の対象外とし、§30.1（`rejected_count` を含む）に従う。§30 のeventの意味、§30.1 の集約、`OBS-WHK-001`〜`005` は変えない。`webhook.zeptomail.*` には適用しない。対象はWebhook requestの処理（`API-WHK-001`）で、`SPEC-150` §27 の内部retryと §42 の照合worker（`RECON.STRIPE_WEBHOOK`）が同じReceiptを再処理するときのeventと値は、それらを実装する前に定める。

**OBS-WHK-006:** Stripeの処理eventは、§15 の共通項目と `signature_secret_slot`（`OBS-WHK-005`）のほかに、次の項目だけを持つ。§15 の共通項目には加えず、他のeventでは出力しない（§14、§49）。

| Field | 型 | 出力するevent |
|---|---|---|
| `webhook_event_type` | `SPEC-070` §15 の5つのEvent typeのいずれか、または `UNSUBSCRIBED`（購読しないtype。元の値は出力しない） | すべて |
| `webhook_duplicate` | boolean。`SPEC-110` §32 手順6で既存のReceiptを読んだ場合は `true` | `signature_verified` を除くすべて。出力する時点でReceiptを作成も読取りもできていない場合は `null` |
| `webhook_processing_result` | `PROCESSED\|IGNORED\|FAILED_RETRYABLE\|REVIEW_REQUIRED`、または `null`。commitを確認できた結果だけを入れ、確認できなければ `null` とする | `duplicate`、`processing_completed` |
| `expected_amount`・`observed_amount` | 整数（最小通貨単位）、または `null` | `processing_completed` で、そのrequestがStripeの照会の結果から `SESSION_AMOUNT_MISMATCH`・`SESSION_CURRENCY_MISMATCH`（`SPEC-150` `REL-PAY-018`）を判定したときだけ。結果、`webhook_processing_result`、`error_code` を問わない（下の「金額・通貨の値」） |
| `expected_currency`・`observed_currency` | 大文字3文字の通貨コード、または `null`（値がない、または3文字の英字でない） | 同上 |

- `provider=STRIPE`、`provider_event_ref` は検証済みのEvent ID、`provider_object_ref` はEventの対象のCheckout Session IDまたはRefund ID（読めなければ `null`）、`actor_type=EXTERNAL_PROVIDER`、`actor_ref=STRIPE`（§19.1）、`operation_id=API-WHK-001`、`business_cause_ref=null` とする。`target_type`・`target_ref` は、出力する時点までにPayment BindingからOrderを解決できた場合だけ `ORDER` とOrderのPublic Referenceとする（`signature_verified`・`received`・`duplicate` は解決の前に出力するので、値を持たない）。
- `is_retry` は、出力する時点までに、そのrequestが `SPEC-110` §32 手順9の引き継ぎに成功した（条件付き更新が1行で、そのCOMMITの成功を確認した）、または手順10の再処理を始めた場合だけ `true` とし、それ以外は `false` とする。したがって、`signature_verified` は手順6のReceiptの読取りの前に出力するので、同じEventの再受信でも常に `false` とする（同じEventの再受信と再処理は、同じ `request_id` の `received`・`duplicate`・`processing_completed` で分かる）。`duplicate` と、Receiptを読めない、引き継ぎのCOMMITの成否が不明、または引き継ぎが終わる前にhard deadlineに達したときの `processing_completed` も `false` とする。
- `duration_ms` は `duplicate` と `processing_completed` に付け、handlerの開始からの時間とする。
- raw body、署名、Secret、顧客の氏名・Email・住所・カード情報、URL、metadataの値は出力しない（`OBS-WHK-001`、`OBS-PAY-002`）。

**OBS-WHK-007:** 出力の時点と値は次のとおりとする。

| event | 時点 | `level` | `result` | `failure_class` | `error_code` |
|---|---|---|---|---|---|
| `signature_verified` | `SPEC-110` §32 手順5まで通過したrequestごとに1件 | `INFO` | `SUCCESS` | `SUCCESS` | `null` |
| `received` | 業務処理を始めるrequest（手順6でReceiptを作った、手順9で引き継いだ、手順10で再処理する）ごとに1件 | `INFO` | `SUCCESS` | `SUCCESS` | `null` |
| `duplicate` | 手順7・8で、保存済みの結果を返す | `INFO` | `NOOP` | `SUCCESS` | `null` |
| `duplicate` | 手順9の条件付き更新が0行 | `INFO` | `NOOP` | `CONFLICT_LOSER` | `null` |
| `processing_completed` | 次の表 | 次の表 | 次の表 | 次の表 | 次の表 |
| `correlation_failed` | Eventを正規の行へ対応づけられない、またはReview記録のtransactionがlockの後に選んだ最終の `condition` が `SESSION_CORRELATION_MISMATCH` で、Receiptを `REVIEW_REQUIRED` にするtransactionがcommitした後、またはそのCOMMITの成否が不明で、その後も確かめられないとき（次の表の1行目）。成立していなかったと確かめた場合と、lockの前にcorrelationの不一致を判定していても、lockの後にPayment Bindingが非activeで最終の `condition` が `BINDING_NOT_ACTIVE` になった場合（`SPEC-150` `REL-PAY-018`）は出力しない。`processing_completed` に加えて1件 | `ERROR` | `FAILED` | `CONSISTENCY_FAILURE` | `PAYMENT_BINDING_UNRESOLVED`（`SPEC-150` `REL-WHK-010` の `completed`）、`REFUND_RECORD_UNRESOLVED`（`REL-WHK-011`）、`SESSION_CORRELATION_MISMATCH`（`REL-PAY-018`） |

`duplicate` と `processing_completed` は、手順6へ進んだrequestごとに、応答を決めたときに、どちらか1件だけを出力する。応答を決める時点までに重複（手順7・8、または手順9の条件付き更新が0行）と分かった場合は `duplicate`、それ以外は `processing_completed` とする。hard deadlineで `processing_completed` を出力した後に、手順6の読取りまたは手順9の条件付き更新が終わって重複と分かっても、`duplicate` は出力しない（業務処理もしない）。この重複は、5xxを受けたStripeの再送の `duplicate` で観測する（`OBS-WHK-002`）。`processing_completed` の値は、次の表を上から見て最初に当たる行とする。hard deadlineの時点でDBの処理がまだ終わっていない場合は、COMMITの応答を待っている間も含めて3行目とする。1行目は、応答を決める時点までに、COMMITの成否が不明のまま処理が終わった場合とする。

| 結果 | `webhook_processing_result` | `level` | `result` | `failure_class` | `error_code` |
|---|---|---|---|---|---|
| このrequestのtransaction（業務の変更、Receiptの作成・引き継ぎ・結果の更新）のCOMMITの成否が不明で、その後の読取り・条件付き更新でも確かめられない（条件付き更新が0行の場合を含む） | `null` | `WARN` | `PENDING` | `UNKNOWN_RESULT` | `null` |
| 手順16の条件付き更新が0行 | `null` | `INFO` | `NOOP` | `CONFLICT_LOSER` | `null` |
| DBの一時障害またはhard deadlineで、Receiptを作成・読取り・更新できない | `null` | `WARN` | `FAILED` | `TEMPORARY_FAILURE` | `DATABASE_TEMPORARY_FAILURE` |
| 上以外の例外で、Receiptを作成・読取り・更新できない | `null` | `ERROR` | `FAILED` | `TEMPORARY_FAILURE` | `UNEXPECTED_INTERNAL_ERROR` |
| 確定・失効をcommitした | `PROCESSED` | `INFO` | `SUCCESS` | `SUCCESS` | `null` |
| `checkout.session.completed` で、Orderが既に確定済みのため変更がない | `PROCESSED` | `INFO` | `NOOP` | `SUCCESS` | `null` |
| 業務処理の対象でない | `IGNORED` | `INFO` | `NOOP` | `SUCCESS` | `null` |
| Reviewへ送った | `REVIEW_REQUIRED` | `ERROR` | `FAILED` | `CONSISTENCY_FAILURE` | `condition`（`SPEC-150` `REL-PAY-017`・`REL-PAY-018`）、`condition` のないCaseではreason code（Caseが2件なら先に記録したもの）、Caseのない場合は `correlation_failed` と同じ値 |
| 業務のtransactionが制約違反を `SPEC-150` `REL-DB-002` のconsistency failureと分類してrollbackした（`REL-PAY-017` の `23505`、`REL-REC-018` の `23514` など） | `FAILED_RETRYABLE` | `ERROR` | `FAILED` | `CONSISTENCY_FAILURE` | `DATABASE_CONSTRAINT_VIOLATION` |
| 一時失敗 | `FAILED_RETRYABLE` | `WARN` | `FAILED` | `TEMPORARY_FAILURE` | 次の表 |
| 想定外の例外 | `FAILED_RETRYABLE` | `ERROR` | `FAILED` | `TEMPORARY_FAILURE` | `UNEXPECTED_INTERNAL_ERROR` |

一時失敗の `error_code` は、次の表を上から見て最初に当たる値とする。

| `error_code` | 場合 |
|---|---|
| `PROCESSING_BUDGET_EXCEEDED` | soft budget（`SPEC-150` §9）までに業務処理が終わらない |
| `STRIPE_TEMPORARY_FAILURE` | Stripeの照会の失敗（応答の形の不一致を含む。詳細は `payment.checkout.provider_call`） |
| `DATABASE_TEMPORARY_FAILURE` | このrequestのDBの読取りまたは業務のtransactionの一時障害。COMMITの成否が不明だった後に、条件付き更新で成立していなかったと確かめた場合を含む |
| `PAYMENT_STATE_UNCONFIRMED` | 照会の結果が確定・失効の根拠にならない。`checkout.session.completed` では、Sessionが `complete`・`paid` でない、またはPaymentIntent・Chargeがない・`succeeded` でない。`checkout.session.expired` では、`AWAITING_PAYMENT` のOrderの照会の結果が `expired`・`unpaid` でも `complete`・`paid` でもない |
| `ORDER_STATE_CHANGED` | lockの後に読んだOrder・Payment Binding・Checkout Attemptが、lockなしで読んだ値から変わり（Payment Bindingの非activeを含む）、この処理では結果を決められない |

- 想定外の例外を `TEMPORARY_FAILURE` とするのは、本eventがoperation終了eventで分類を要し（§15）、応答が5xxで同じEventが再送され、再処理の対象になるためである。原因の区別は `level` と `error_code` による。
- 金額・通貨の値: 照会の結果から `SESSION_AMOUNT_MISMATCH`・`SESSION_CURRENCY_MISMATCH` を判定したrequestは、そのrequestの `processing_completed` に、期待値と観測値の4項目を必ず出力する。Reviewのcommitを確認できた場合だけでなく、hard deadlineで応答した場合、COMMITの成否が不明の場合、条件付き更新が0行の場合、`FAILED_RETRYABLE` になった場合、lockの後の読み直しで別の `condition` を記録した場合も同じとする。`level`・`result`・`failure_class`・`error_code` は上の表のまま変えない。判定は、判定を始める時点でsoft budgetを過ぎていないことを確かめた場合だけ行い、その確認、判定、4項目の値の保持を、途中で非同期の処理を待たずに続けて行う（`SPEC-150` `REL-PAY-018` の1）。照会の結果をsoft budgetまでに得ていても、その後のDBの読取りや処理の遅れで判定を始める時点がsoft budgetを過ぎれば、判定しない（`FAILED_RETRYABLE`、`PROCESSING_BUDGET_EXCEEDED`）。hard deadlineで応答した後に処理が再開した場合も同じとする。したがって、判定と値の保持はhard deadlineの応答より前に終わり、`processing_completed` を出力した後に新しく判定することはない。判定した後にsoft budgetを過ぎた場合は、判定したrequestとして4項目を出力する。応答の後にcommitしたReviewの値も、先に出力した `processing_completed` に必ず残る。
- hard deadlineで応答した後に残った処理は、`processing_completed` を重ねて出力しない。応答の後に業務処理を始めた場合の `received` は、`processing_completed` の後に出力する。ただし、その処理が後からcommitした場合も、`correlation_failed`、`consistency_review.lifecycle.changed`（`OBS-REC-007`）と、下の `payment.*`・`ticket.issuance.completed` は、それぞれの条件に従って出力する（Reviewに入ったことの観測を失わないため。`OBS-WHK-004`）。
- rate limitで拒否したrequestはStripeの処理eventを出力しない（§24.1 の `ratelimit.decision.completed` による）。
- Stripeでは `permanent_rejection` を出力しない。`SPEC-110` §32 手順4・5 の拒否は `security.fail_closed.triggered`（§22.2 `OBS-SEC-012`）で記録する。
- §25 の `payment.webhook.received`・`payment.webhook.processing_completed` は、`webhook.stripe.received`・`webhook.stripe.processing_completed` が表すものとし、別に出力しない。
- `OBS-PAY-003` の `CONSISTENCY_FAILURE` は、Reviewのcommitを確認した `processing_completed` の4項目と `error_code` で満たす。応答までに確認できなかった場合は、期待値と観測値を `processing_completed` の4項目で、不整合の記録を、commitを確認した後の `consistency_review.lifecycle.changed`（`OBS-REC-007`）で残す。
- `payment.order.review_required` は、Orderを実際に `REVIEW_REQUIRED` にしたtransactionのCOMMITの成功を確認した後にだけ、`payment.confirmation.completed` と `ticket.issuance.completed` は、確定のtransactionのCOMMITの成功を確認した後にだけ出力する。

**OBS-WHK-008:** §42 の `r39x_webhook_receipts_total` と `r39x_webhook_processing_duration_seconds` の `result` labelは、`provider=STRIPE` では次の有限集合とし、requestごとに1つだけ、`duplicate` または `processing_completed` を出力したときに、その出力した値で数える（`signature_rejected` と `event_rejected` は拒否したときに数える）。hard deadlineで `processing_completed` を出力した後に、重複、業務処理の結果、またはcommitが分かっても、数え直したり加えたりしない。

```text
signature_rejected
event_rejected
duplicate
processed
ignored
failed_retryable
review_required
superseded
unknown_result
unavailable
unexpected_error
```

`signature_rejected` は、§30.1 の集約の対象の拒否（signatureの欠落・不正、timestamp tolerance外）だけに使う。`event_rejected` は、§30.1 の集約の対象外の拒否（`OBS-SEC-012`。signature検証の成功の後の、JSONとして読めないpayload、provider eventの形の不備、`livemode` の不一致、トップレベルの `account`、およびsignature検証の入力がraw bytesでない場合）に使う。どちらも `r39x_webhook_receipts_total` だけに使う。`OBS-ALT-027`（§47）は `signature_rejected` だけを数え、`event_rejected` では発報しない。`event_rejected` の拒否は、毎回出力する `ERROR` の `security.fail_closed.triggered` と `r39x_security_fail_closed_total` で観測する。`duplicate` は `duplicate` のeventを出したrequest、残りは `processing_completed` を出したrequestに使う。`processed`・`ignored`・`failed_retryable`・`review_required` は `webhook_processing_result` の値、`unknown_result`・`superseded`・`unavailable`・`unexpected_error` は表の1〜4行目に対応する。rate limitと本文の大きさで拒否したrequestと、本文の読取り中にhard deadlineに達したrequestなど、手順6へ進まずに応答したその他のrequestは数えない。


# Part VI — Audit Event

## 31. Application LogとAudit Eventの分離

Application LogとAudit Eventは別record classとする。

| Aspect | Application Log | Audit Event |
|---|---|---|
| Primary purpose | runtime diagnosis / performance / dependency / retry | privileged and security-sensitive operation accountability |
| Storage semantics | external/log sinkを想定、samplingあり | Business Database append-only persistence |
| Sampling | §47で一部可 | **禁止** |
| Retention | §48 | §48のAudit retention |
| Business mutation dependency | 通常は非blocking | §36のrequired operationではblocking / transactional |
| Free-form detail | 禁止、schema allowlist | 禁止、schema allowlist |
| PII / Secret | redaction必須 | redaction必須 |

**OBS-AUD-001:** Application Logの存在をAudit Event persistence成功の代替にしてはならない。

**OBS-AUD-002:** Audit Eventをlog sampling、log ingestion quota、dashboard retentionに依存させて失ってはならない。

## 32. Audit Event ID / event model

Audit Eventは1件ごとに独立したimmutable recordとする。

Canonical `audit_event_type`:

```text
PRIVILEGED_OPERATION
PRIVILEGED_OPERATION_DENIED
BUSINESS_EFFECT
RECOVERY_EXECUTION
SECURITY_SENSITIVE_OPERATION
EMERGENCY_ADMIN_RECOVERY
```

Canonical `audit_result`:

```text
REQUESTED
AUTHORIZED
REJECTED
COMMITTED
NOOP
PENDING
UNKNOWN
FAILED
```

Canonical `precondition_result`:

```text
PASSED
FAILED
NOT_APPLICABLE
UNKNOWN
```

**OBS-AUD-003:** Audit Eventの`result`はDomain Stateではない。Order/Ticket/Notification等のStateをrenameしない。

## 33. `app.audit_events` physical persistence

`SPEC-100 §44` の限定委譲に基づき、Business Schema `app` に次のappend-only tableを追加する。

### 33.1 Columns

| Column | Type | Null | Rule |
|---|---|---:|---|
| `id` | bigint identity | No | PK。通常log / client / dashboardへ露出しない |
| `audit_event_id` | uuid | No | `gen_random_uuid()`, UNIQUE |
| `occurred_at` | timestamptz | No | `transaction_timestamp()` |
| `audit_event_type` | text | No | §32 allowlist CHECK |
| `actor_type` | text | No | §19 allowlist CHECK |
| `actor_ref` | text | Yes | safe Public Reference / safe operator ref / fingerprint only |
| `effective_role` | text | Yes | `STAFF\|ADMINISTRATOR` only when evaluated |
| `capability` | text | Yes | upstream canonical capability only |
| `operation_id` | text | No | existing API Operation ID or §9.1 bounded internal key |
| `operation_execution_id` | uuid | No | one execution instance |
| `target_type` | text | Yes | §20 registry |
| `target_ref` | text | Yes | Public Reference / safe logical ref |
| `request_id` | uuid | Yes | HTTP operation when present |
| `business_cause_ref` | text | Yes | safe cause reference |
| `transport_idempotency_fp` | char(32) | Yes | §11 fingerprint |
| `provider` | text | Yes | `STRIPE\|ZEPTOMAIL\|NEON_AUTH\|NEON_DB` |
| `provider_event_ref` | text | Yes | allowlisted exact provider event ID |
| `provider_object_ref` | text | Yes | allowlisted operational provider object ID |
| `provider_idempotency_fp` | char(32) | Yes | §11 fingerprint |
| `precondition_result` | text | No | §32 allowlist |
| `audit_result` | text | No | §32 allowlist |
| `failure_class` | text | Yes | `SPEC-150` class |
| `reason_code` | text | Yes | bounded safe reason only |
| `before_state` | text | Yes | allowlisted state only |
| `after_state` | text | Yes | allowlisted state only |
| `changed_fields` | text[] | No | default empty; field-name allowlist only |
| `safe_change_summary` | jsonb | No | default `{}`; operation-specific allowlist |
| `consistency_review_ref` | uuid | Yes | Case Public Reference |
| `recovery_execution_id` | uuid | Yes | recovery correlation |
| `created_at` | timestamptz | No | same as insert transaction time |

Indexes:

```text
pk_audit_events
uq_audit_events_audit_event_id
ix_audit_events_occurred_at(occurred_at DESC)
ix_audit_events_actor_time(actor_ref, occurred_at DESC) WHERE actor_ref IS NOT NULL
ix_audit_events_operation_time(operation_id, occurred_at DESC)
ix_audit_events_target_time(target_type, target_ref, occurred_at DESC) WHERE target_ref IS NOT NULL
ix_audit_events_request(request_id) WHERE request_id IS NOT NULL
ix_audit_events_recovery(recovery_execution_id) WHERE recovery_execution_id IS NOT NULL
ix_audit_events_review(consistency_review_ref) WHERE consistency_review_ref IS NOT NULL
```

`safe_change_summary` MAY contain only values explicitly allowed in §35. It MUST NOT become a generic row dump.

### 33.2 Append-only enforcement

- Application runtime may `INSERT` only.
- Runtime may not `UPDATE` or `DELETE` audit rows.
- Normal Administrator / Staff roles do not receive direct table access.
- Normal application feature must not hard delete Audit Events.
- Retention purge, when due, is a separate infrastructure-controlled operation and MUST itself emit operational security evidence; implementation wiring belongs to `SPEC-180`.

**OBS-AUD-004:** `UPDATE app.audit_events` and ad-hoc row correction are prohibited. Incorrectly emitted events remain and a compensating/correction Audit Event MAY be appended with reference to the prior `audit_event_id` in an allowlisted `reason_code`, never by mutating history.

## 34. Audit actor / role / capability contract

For authenticated Admin / Staff operations, Audit Event MUST contain:

- `actor_type=ADMINISTRATOR` or `STAFF`
- `actor_ref=Business Profile public_ref`
- actual `effective_role` used by authorization
- exact required canonical `capability`
- exact server `operation_id`
- target Public Reference when applicable
- `request_id`
- `operation_execution_id`
- authorization/precondition result
- business result

For a denied privileged operation:

- if a verified Business Profile exists, record safe actor ref
- if denial occurs before safe identity resolution, use Application Security Event rather than inventing an Audit actor
- target existence MUST not be exposed solely to produce Audit detail

**OBS-AUD-005:** UI button click is not Audit Authority. Audit Event is emitted by the server-side operation after current Authentication / Authorization evaluation.

## 35. Before / after allowlist

Full row before/after JSON MUST NOT be stored.

Canonical safe change summary:

| Operation | Allowed before/after detail |
|---|---|
| Role grant/revoke | role, assignment state, target profile public ref |
| Refund | Refund Record state, requested amount/currency, provider result category |
| QR rotation | key version, token relation state `ACTIVE/REVOKED`; raw token/digest absent |
| Reservation cancellation | Reservation state, Ticket state, Slot state (`SOLD` remains) |
| Inventory adjustment | held/committed/available safe counters, signed adjustment quantity, fixed reason code `ADMINISTRATIVE_CAPACITY_ADJUSTMENT` |
| Goods Handoff | `PENDING -> COMPLETED`, quantity, Goods Item ref |
| Check-in | Ticket state transition and check-in purpose/outcome only |
| Public Content | Publication State and changed field names; body content not copied |
| Entry Ticket Offering sales config mutation (`API-ADM-ENT-SALES-003`、`UCR-160-008`) | changed field names（値は含めない）、`before_state` / `after_state` = `sale_control_state`、`safe_change_summary` = `sales_capacity_before`・`sales_capacity_after`・`held_quantity`・`committed_quantity`（counterはlockした時点の値。本Operationはcounterを変えない）。名称・説明・価格・通貨・期間・受付時間の値は含めない |
| Initial data seeding | created Event / Offering / Goods / Karaoke Sales Configuration / Exclusive Scope / Karaoke Slot public ref, changed field names（値は含めない。GoodsはInventoryの項目名を含む）, Offering・Goods・Karaoke Sales Configurationの `after_state=SUSPENDED`, Karaoke Slotの `after_state=AVAILABLE` |
| Notification retry/cancel | Notification Domain State, Job Processing State, Attempt number/snapshot revision; Email absent |
| Consistency Review recovery | Case reason code, unresolved/resolved state, related public refs |
| Slot mutation | state/time field names, old/new safe timestamps where relevant |
| Emergency Admin recovery | active Administrator count before/after, target profile public ref |

**OBS-AUD-006:** Public Content body, Email body, full recipient Email, QR material, provider raw payload, Session material and secrets MUST NOT be put in `safe_change_summary`.

## 36. Audit persistence failure boundary

### 36.1 Local high-risk mutation

For a high-risk mutation whose Business effect commits in one Business Database transaction, the required final `BUSINESS_EFFECT` / `PRIVILEGED_OPERATION` Audit Event MUST be inserted in the **same transaction** as the local Business effect.

This applies at minimum to:

- Role Assignment grant/revoke
- QR token rotation local state change
- Karaoke Reservation cancellation local state change
- Goods Inventory adjustment
- Goods Handoff completion
- Entry Check-in
- Karaoke Check-in
- Public Content create / update / publish / archive / restore-draft（FAQ・Announcement。`SPEC-110` §46.1）、Sponsor Logo create / update / publication（`API-ADM-CNT-019`〜`021`）、Event public fields update（`API-ADM-CNT-002`。NOOPを含む）
- Notification cancel local state change
- any future explicit Recovery command whose corrective mutation is fully local

If Audit insert fails, the Business transaction MUST roll back and the operation MUST NOT report success.

**OBS-AUD-007:** This requirement adds an append-only side record to the same transaction but does not change upstream Domain State, lock order, authorization, or business preconditions.

### 36.2 External Provider side effect

For operations such as Refund or Provider recovery that contain an external side effect outside a DB transaction:

1. Before Provider call, persist/reuse the canonical processing record and a `REQUESTED` Audit Event in the same local transaction.
2. Execute Provider call outside the DB transaction per upstream rules.
3. Persist Provider result and final Audit Event in the same local result transaction.
4. If step 3 fails after Provider may have succeeded, do **not** roll back or repeat the Provider side effect blindly. Classify according to `SPEC-150` as Unknown / reconciliation-required and emit Application Log evidence if available.

**OBS-AUD-008:** Audit persistence failure after a possible Provider side effect MUST never cause a new Refund, Checkout, Email Delivery Attempt, ZeptoMail send, new Provider Idempotency Key or new Provider Correlation Key.

### 36.3 Rejection / denial

Authenticated privileged operation rejection SHOULD persist a `PRIVILEGED_OPERATION_DENIED` Audit Event in a short dedicated DB transaction when Business Database is available.

If the Database itself is unavailable:

- the operation remains denied / failed closed
- no Business mutation is allowed
- the inability to persist the denial Audit Event is an `ERROR` Observability Failure and increments the audit-write-failure metric
- the system MUST NOT weaken authorization to make the Audit Event writable

### 36.4 Application Log sink failure

Application Log sink failure does not by itself roll back ordinary Business mutation if required Audit persistence succeeded. Audit-required mutation is governed by Audit DB persistence, not external log ingestion availability.

## 37. Required Audit operations

The following MUST be auditable for success, authenticated rejection, and important failure where the server can safely identify the actor/target.

| Operation / effect | Audit target | Required correlation |
|---|---|---|
| Role Assignment create / revoke | Role Assignment + target Profile | actor role/capability, request, before/after |
| last Administrator protection rejection | Role Assignment / target Profile | reason `LAST_ADMINISTRATOR_PROTECTION` |
| full Refund request | Order + Refund | Business Cause, Transport/Provider fingerprints, Stripe Refund ref when known |
| full Refund provider result | Refund | provider result, Unknown/reconciled state |
| QR token rotation | Entry/Karaoke Ticket | old/new key version/state; no token |
| Karaoke Reservation cancellation | Reservation | Ticket + Slot safe state refs |
| Goods Inventory adjustment | Goods | before/after counters + fixed reason code `ADMINISTRATIVE_CAPACITY_ADJUSTMENT` |
| Goods Handoff completion | Goods Handoff / Item | Staff/Admin actor, outcome |
| Entry Check-in | Entry Ticket | Staff actor, outcome, check-in ref if available |
| Karaoke Check-in | Karaoke Ticket | Staff actor, outcome, time-window result |
| Public Content create / update / publish / archive / restore-draft（`API-ADM-CNT-005`〜`008`・`015`、`011`〜`014`・`016`。`SPEC-110` §46.1） | Public Content（`target_type=PUBLIC_CONTENT`、`target_ref` は `faq_ref`・`announcement_ref`） | Publication State before/after, changed field names（本文・値は含めない）, `audit_result` は `COMMITTED`（既に目標Stateの命令、および値が変わらないPATCHのNOOPは `NOOP`。PATCHの changed field names は実際に値が変わったFieldだけ）。authenticated rejectionはCapabilityの拒否（§36.3）を指し、認可を通った後の `400`・`404`・`409` ではAuditを書かない。同じ `Idempotency-Key` のreplay（`SPEC-110` §46.1 の4・8）は新しいAuditを書かない |
| Event update（`API-ADM-CNT-002`） | Event（`PUBLIC_CONTENT`） | changed field names（実際に値が変わったFieldだけ。値は含めない。NOOPは空）, event ref, `audit_result` は `COMMITTED`（値が変わらないPATCHは `NOOP`）。認可を通った後の `400`・`404`・`409`・`422` ではAuditを書かない。同じ `Idempotency-Key` のreplayは新しいAuditを書かない（`SPEC-110` `UCR-110-030`） |
| Sponsor Logo create / update / publication（`API-ADM-CNT-019`〜`021`。`SPEC-110` §47.1） | Public Content（`target_type=PUBLIC_CONTENT`、`target_ref` は `logo_ref`） | Publication State before/after, changed field names（名称・URLの値は含めない。PATCHは実際に値が変わったFieldだけ）, `audit_result` は `COMMITTED`（値が変わらないPATCHのNOOPは `NOOP`）。authenticated rejectionはCapabilityの拒否（§36.3）を指し、認可を通った後の `400`・`404`・`409`・`422`・`503` ではAuditを書かない。同じ `Idempotency-Key` のreplayは新しいAuditを書かない（`SPEC-110` §47.1、`UCR-110-032`） |
| Entry Ticket Offering sales config mutation (`API-ADM-ENT-SALES-003`) | Offering（`target_type=ENTRY_TICKET_OFFERING`。Eventの更新（`API-ADM-CNT-002`）は `PUBLIC_CONTENT`。初期データの作成と同じ型で追跡する） | actor role/capability `entry_sales.manage`, changed field names, before/after capacity safe counters（§35）, result。記録の範囲は下記（`UCR-160-008`） |
| Karaoke Sales Configuration mutation (`API-ADM-KRK-SALES-003`) | Sales Configuration | actor role/capability `karaoke_sales.manage`, changed field names, result |
| Administrative Handoff Completion (`API-ADM-HOF-003`) | Goods Handoff / Goods Order Item | `goods_handoff.manage` actor（`goods_handoff.execute` と区別）, Handoff ref / Goods Item ref, before/after safe state, result, Customer PII最小化 |
| explicit recovery command (`API-ADM-REC-003〜007`) | exact target（Checkout Attempt / Order / Refund / Notification / Consistency Case） | exact Operation ID, Business Cause / provider reference category, same-key preservation, result / unknown classification, post-verification |
| Notification retry | Notification Request / Email Job | attempt number, snapshot revision, result |
| Notification cancel | Notification Request | Domain/processing state result |
| Consistency Review manual recovery | Case + primary target | Case reason, Recovery Execution ID, recovery kind |
| automatic repair that changes Business state | repaired target + Case when present | `SYSTEM_WORKER`, Recovery Execution ID, recovery kind, post-verification result |
| explicit `recovery.exception.execute` | exact target | exact recovery command, never generic |
| emergency Administrator bootstrap/recovery | target Profile / Role Assignment | Infrastructure operator ref, active admin count before/after |
| initial data seeding（`SPEC-180 §45.3`。作成した行ごと。Goods InventoryはGoodsに含める） | Event（`PUBLIC_CONTENT`）/ Entry Ticket Offering（`ENTRY_TICKET_OFFERING`）/ Goods（`GOODS`）/ Karaoke Sales Configuration（`KARAOKE_SALES_CONFIGURATION`）/ Exclusive Scope（`KARAOKE_EXCLUSIVE_SCOPE`）/ Karaoke Slot（`KARAOKE_SLOT`） | Infrastructure operator ref, `operation_id=PROVISION.INITIAL_DATA_SEED`, changed field names, Offering・Goods・Karaoke Sales Configurationの `after_state=SUSPENDED`、Karaoke Slotの `after_state=AVAILABLE`（Eventと Exclusive Scopeは `after_state` を持たない）, result |
| security-sensitive configuration operation owned by this system | Security Configuration | changed setting names only, never secret values |

Canonical化済みの `API-ADM-REC-003〜007`、`API-ADM-HOF-003`、`API-ADM-ENT-SALES-003` / `API-ADM-KRK-SALES-003` は上表のrequired Audit targetであり、今後Canonical Ownerへ追加される明示Recovery command / Admin mutationにも同じcontractを適用する。一方、`API-ADM-HOF-001` / `API-ADM-HOF-002` はAdmin authoritative readでありrequired Audit targetではない（§3.1 / `OBS-AUD-013`）。

Public Contentの管理mutationが `SPEC-110` §41 `API-ADM-READ-004` の `500`（保存値が応答schemaを満たさない、またはEventが2件以上）で終わった場合は、上表のimportant failureとして扱わない（`UCR-110-031`）。業務更新と同じtransactionのAuditはrollbackで残らず、別のtransactionでもAuditを書かない（変更は起きていない）。調査にはApplication Logの `request_id` を使う。

**OBS-AUD-009:** Automatic repair that changes Business state MUST append a `RECOVERY_EXECUTION` Audit Event with `actor_type=SYSTEM_WORKER`; read-only reconciliation/no-op checks remain Application Log/Metric only.

**OBS-AUD-011:** `recovery.exception.execute` Audit Event MUST identify the concrete recovery kind / Operation ID. Storing only `capability=recovery.exception.execute` is insufficient.

**OBS-AUD-012:** `API-ADM-ENT-SALES-003` / `API-ADM-KRK-SALES-003` / `API-ADM-HOF-003` / `API-ADM-REC-003〜007` は success / authenticated rejection / important failure を、exact Operation ID、actor role/capability、target Public Reference、request correlation、business/result classification でAudit可能にする。secret、raw QR、raw provider body、full Email、Internal IDを含めない。

`API-ADM-ENT-SALES-003` の記録（`UCR-160-008`）: 成功は業務の更新と同じtransactionで `PRIVILEGED_OPERATION` / `COMMITTED`（`precondition_result=PASSED`）、値が1つも変わらない成功は同じ型の `NOOP`（`changed_fields` は空）とする。同じ `Idempotency-Key` のreplayでは記録しない。認可の後の `409 STATE_CONFLICT`（`expected_updated_at` の不一致）と `422 DOMAIN_RULE_VIOLATION`（期間・定員・通貨）は、業務のtransactionの後に短い専用transaction（§36.3）で `PRIVILEGED_OPERATION_DENIED` / `REJECTED`、`precondition_result=FAILED`、`target_ref`=offering ref、`reason_code`=応答のerror code（`STATE_CONFLICT` / `DOMAIN_RULE_VIOLATION`）として記録する。定員の `422` では §35 のcounterも記録し、`sales_capacity_after` は要求した値とする。Capability不足の `403` は `reason_code=CAPABILITY_DENIED`、`target_ref=null` とする（対象の存在をAuditのために確かめない。§34）。`400`・`404`・`429`・`503` のためにAuditを新たに書かない（Application Logだけとする）。ただし、commitの成否が不明な `503`（`SPEC-110` §51）では、commitが成立していれば、同じtransactionで書いた変更または `NOOP` のAuditとTransport Idempotencyの記録は確定しており、そのまま残す（同じ `Idempotency-Key` の再送はreplayとして既存の結果へ収束し、Auditを重ねない）。応答schemaを満たさない保存値の `500`（`SPEC-110` §48.1 保存値）でもAuditを書かない。

**OBS-AUD-013:** `API-ADM-HOF-001` / `API-ADM-HOF-002` はAdmin authoritative read / filterであり、required Audit targetではない。server-side queryとしてoperation-level Application Log / Metric / correlation（`request_id`、`operation_id`、`operation_execution_id`、actor、`result`）だけをemitし、Audit Eventを要求しない。このreadにAudit Eventを要求または生成してはならない。secret、raw QR、raw provider body、full Email、Internal IDを含めない。

**OBS-AUD-014:** 初期データの投入（`SPEC-180 §45.3`、`SPEC-100 §13.5`）は、作成した行ごとに1件のAudit Eventを、投入と同じtransactionで記録する。`audit_event_type=BUSINESS_EFFECT`、`actor_type=INFRASTRUCTURE_OPERATOR`（`actor_ref` はdeployment環境が提供する固定のnon-secret subject）、`operation_id=PROVISION.INITIAL_DATA_SEED`（§9.1 のbounded internal key。API Operation IDではない）、`audit_result=COMMITTED`、`precondition_result=PASSED`、`target_ref` は作成した行のPublic Referenceとする。`target_type` と `after_state` は §37 の表に従う。Goods Inventory（Public Referenceを持たないsupport row。§20）は別のAudit Eventを作らず、親のGoodsのAudit Eventの `changed_fields` にInventoryの項目名を含める。`changed_fields` は作成時に値を持つ項目名だけで、値を `safe_change_summary` へ入れない。`NOOP` と、行を作らない対象（`EXISTING`・`DEFERRED`。`SPEC-100` `DB-SEED-001`）はApplication Logだけにする（`OBS-AUD-009` のno-op checkと同じ）。`FAILED`（rollbackを確認できた失敗）は全体をrollbackして対象の行が残らないため、§37 の「安全にactor / targetを識別できる」対象がなく、Audit Eventを作らない（Audit insertの失敗は投入全体をrollbackする。§36、`DB-SEED-005`）。`UNKNOWN_RESULT`（`SPEC-180` `INF-SEED-004`。COMMIT送信後、acknowledgement受領前の接続断で、再照合もできなかった場合）では、COMMITが成立していれば行とAudit Eventが残りうる。残ったAudit Eventは、コマンドが削除・修復せず、再実行の再照合（`DB-SEED-002`）が `operation_execution_id` で参照する。`UNKNOWN_RESULT` に対してAudit Eventを追加で作らず、`reliability.unknown_result.opened`（§22、`OBS-DB-004`）のApplication Logだけを出す。Application Logの共通項目と、コマンドの結果からlogの `result` への対応は `SPEC-180` `INF-SEED-005` に従う（§15）。名称・日時・会場・価格・Karaoke Slotのwindow・入力の値を、Audit Eventに入れない。対象を追加する場合（`SPEC-100 §13.5`）は、`INF-SEED-003`、本Rule、§37 の対象も同時に改訂する。

## 38. Audit data access

Audit data is not a normal Customer, Staff or generic Administrator feature.

- `STAFF` has no Audit dataset read access.
- `ADMINISTRATOR` role alone does not grant direct audit-table access.
- Application Admin UI MAY show operation-local audit summary only if a future upstream API/UX spec explicitly adds it; this specification does not invent that endpoint.
- Full Audit dataset access is restricted to project-owner-authorized incident/security operators through infrastructure-controlled read-only access defined in `SPEC-180`.
- Read-only access MUST not include DB credentials capable of modifying Business state.
- Audit export, if operationally necessary, follows `SPEC-140` support-copy rule and is access restricted with maximum 7-day temporary copy retention.

**OBS-AUD-010:** Incident tooling MUST display masked/allowlisted fields and MUST not bypass this rule by exposing the raw table through a generic SQL console to ordinary Administrators.

---

# Part VII — Metric Specification

## 39. Metric naming / types

Canonical prefix is:

```text
r39x_
```

Naming rules:

- Counter: suffix `_total`
- Histogram: base unit suffix such as `_seconds`
- Gauge: semantic noun without `_total`; use `_current` or `_oldest_age_seconds` where clarity requires
- snake_case only
- label names snake_case
- all metric labels MUST be bounded enums or source-controlled operation/route/query registries

Metric types:

- `Counter`: monotonically increasing event count
- `Histogram`: observed duration distribution
- `Gauge`: current queue/count/age state

## 40. Metric cardinality boundary

Allowed label dimensions are limited to these bounded registries where relevant:

```text
environment
service
route          # route template only
method
operation      # Operation ID / internal bounded key
domain
result
failure_class
provider
purpose
state
processing_state
reason_category
query_name
status_class
control        # §22.2 control_category registry
recovery_kind
class_id       # SPEC-140 §68 Class ID registry
instance       # process-local instance id (bounded by live replicas; used only by r39x_rate_limit_store_ready)
```

Forbidden metric labels:

```text
request_id
operation_execution_id
order_ref
ticket_ref
reservation_ref
user/profile/auth subject
email
provider event/message/session/refund ID
idempotency key or fingerprint
raw error message
raw URL
raw QR
network fingerprint
arbitrary exception class
consistency_review_ref
recovery_execution_id
```

**OBS-MET-001:** `error_code` may be represented only through a finite source-controlled `reason_category`; arbitrary provider/application error strings MUST NOT become labels.

## 41. Canonical histogram buckets

These buckets are system-side observability choices, not Provider SLA.

```text
HTTP request seconds:
0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8, 15

DB pool acquisition seconds:
0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2

DB statement seconds:
0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10

DB transaction seconds:
0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8

Provider call seconds:
0.1, 0.25, 0.5, 1, 2, 5, 10, 15

Webhook handler seconds:
0.05, 0.1, 0.25, 0.5, 1, 2, 4, 6, 8

Rate limit store operation seconds:
0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25
```

## 42. Canonical metric catalog

For **every** metric below, forbidden labels are exactly the high-cardinality/sensitive list in §40; there are no per-metric exceptions.

| Metric name | Type | Unit | Description / observe condition | Allowed labels | Cardinality expectation |
|---|---|---|---|---|---|
| `r39x_http_requests_total` | Counter | requests | every completed HTTP request | `environment,service,route,method,status_class` | bounded route registry |
| `r39x_http_request_duration_seconds` | Histogram | seconds | HTTP wall time | `environment,service,route,method` | bounded |
| `r39x_api_failures_total` | Counter | failures | API operation ends non-success excluding normal 4xx validation unless security/domain tracked elsewhere | `environment,operation,domain,failure_class` | bounded operation registry |
| `r39x_authentication_failures_total` | Counter | failures | auth required/invalid/expired/unavailable | `environment,result,reason_category` | <= 16 reason categories |
| `r39x_authorization_denials_total` | Counter | denials | capability/ownership/last-admin denial | `environment,operation,reason_category` | bounded |
| `r39x_rate_limit_decisions_total` | Counter | decisions | every rate limit evaluation outcome | `environment,class_id,result` where `result=allowed|rejected|store_unavailable` | <= 17 classes x 3 results |
| `r39x_rate_limit_store_duration_seconds` | Histogram | seconds | each rate limit store operation | `environment,result` where `result=ok|timeout|error` | exactly 3 results |
| `r39x_rate_limit_store_ready` | Gauge | 0 or 1 | rate limit storeへの接続とscript実行のprobe結果（requestの有無に依存しない。`SPEC-180` `INF-HLT-004` / `INF-HLT-005`）。export時にsnapshotから算出し、最後に成功したprobeから90秒を超えた場合は0 | `environment,instance` | 1 series per live API replica |
| `r39x_db_pool_acquire_duration_seconds` | Histogram | seconds | every pool checkout | `environment,service,result` | low |
| `r39x_db_pool_acquire_failures_total` | Counter | failures | acquire timeout/error | `environment,service,reason_category` | low |
| `r39x_db_pool_connections` | Gauge | connections | current pool aggregate | `environment,service,state` where `state=active|idle|waiting` | exactly 3 states/service |
| `r39x_db_statement_duration_seconds` | Histogram | seconds | repository statement duration | `environment,query_name,result` | source-controlled query registry |
| `r39x_db_transaction_duration_seconds` | Histogram | seconds | transaction wall time | `environment,operation,result` | bounded |
| `r39x_db_transaction_retries_total` | Counter | retries | retry due to `40001`,`40P01`, lock timeout | `environment,operation,reason_category` | low |
| `r39x_db_unavailable_total` | Counter | failures | DB unavailable / connection class failure | `environment,service` | low |
| `r39x_provider_calls_total` | Counter | calls | Stripe/ZeptoMail/Auth provider calls | `environment,provider,operation,result` | bounded |
| `r39x_provider_call_duration_seconds` | Histogram | seconds | provider call wall time | `environment,provider,operation,result` | bounded |
| `r39x_payment_unknown_results_total` | Counter | transitions | Checkout/Payment unknown opened or resolved | `environment,operation,result` | low |
| `r39x_payment_unknown_current` | Gauge | items | current unresolved payment/checkout unknown items | `environment,operation` | low |
| `r39x_refund_unknown_results_total` | Counter | transitions | Refund unknown opened/resolved | `environment,result` | low |
| `r39x_refund_unknown_current` | Gauge | items | unresolved Refund unknown/review requiring provider resolution | `environment,state` | bounded state |
| `r39x_webhook_receipts_total` | Counter | events | Stripe/ZeptoMail received incl duplicate/rejected | `environment,provider,result` | low |
| `r39x_webhook_processing_duration_seconds` | Histogram | seconds | verified webhook processing duration | `environment,provider,result` | low |
| `r39x_checkin_outcomes_total` | Counter | attempts | Entry/Karaoke check-in outcomes | `environment,purpose,result` | bounded outcomes |
| `r39x_karaoke_holds_current` | Gauge | holds | current hold operational categories | `environment,state` | bounded |
| `r39x_karaoke_hold_recoveries_total` | Counter | operations | expiry/release/stuck recovery outcomes | `environment,result` | low |
| `r39x_goods_handoff_outcomes_total` | Counter | attempts | Handoff completed/already completed/conflict/failure | `environment,result` | bounded |
| `r39x_goods_inventory_consistency_failures_total` | Counter | failures | inventory counter/allocation mismatch | `environment,reason_category` | low |
| `r39x_notification_requests_current` | Gauge | requests | Notification Requests by Domain State | `environment,state` | 4 states |
| `r39x_email_jobs_current` | Gauge | jobs | Email Jobs by Processing State | `environment,processing_state` | 5 states |
| `r39x_email_provider_calls_total` | Counter | calls | ZeptoMail provider attempts | `environment,result` | bounded |
| `r39x_email_unknown_current` | Gauge | attempts | unresolved ZeptoMail unknown result | `environment,state` | low |
| `r39x_notification_missing_total` | Counter | detections | missing Notification Request detection / repair | `environment,result` | low |
| `r39x_reconciliation_runs_total` | Counter | runs | reconciliation run completed | `environment,operation,result` | bounded |
| `r39x_reconciliation_items_total` | Counter | items | individual item result | `environment,operation,result,failure_class` | bounded |
| `r39x_reconciliation_last_success_unixtime` | Gauge | unix seconds | last successful run time per reconciliation key | `environment,operation` | bounded |
| `r39x_stuck_processing_current` | Gauge | items | items satisfying `SPEC-150` stuck predicate | `environment,domain,reason_category` | bounded |
| `r39x_consistency_reviews_unresolved` | Gauge | cases | unresolved Case count | `environment,reason_category` | canonical reason categories |
| `r39x_consistency_review_oldest_age_seconds` | Gauge | seconds | oldest unresolved Case age | `environment,reason_category` | canonical reason categories |
| `r39x_manual_recovery_total` | Counter | executions | manual recovery finished | `environment,recovery_kind,result` | bounded recovery registry |
| `r39x_security_fail_closed_total` | Counter | events | Security Fail Closed / rejection requiring security signal | `environment,control,operation` | bounded |
| `r39x_audit_events_total` | Counter | events | successfully persisted Audit Events | `environment,audit_event_type,audit_result` | low |
| `r39x_audit_write_failures_total` | Counter | failures | Audit persistence failure | `environment,operation,reason_category` | bounded |

### 42.1 Gauge computation

Current-state Gauges SHOULD be generated from bounded scheduled queries or in-memory maintained state that is periodically reconciled against Business Database. They MUST NOT require one label series per row.

**OBS-MET-002:** Gauge source query failure MUST not silently publish zero. Exporter must retain last-known sample only if the backend supports staleness semantics and MUST separately increment failure metrics; dashboard must display data freshness.

**OBS-MET-003:** `r39x_reconciliation_last_success_unixtime` is used to detect missing runs without redefining the cadence itself.


## 43. Alert-support metrics

The following additional Gauges/Counters are canonical because specific alert rules require age/health signals without high-cardinality labels.

| Metric name | Type | Unit | Labels | Meaning |
|---|---|---|---|---|
| `r39x_payment_unknown_oldest_age_seconds` | Gauge | seconds | `environment,operation` | oldest unresolved Checkout/Payment unknown age |
| `r39x_refund_unknown_oldest_age_seconds` | Gauge | seconds | `environment,state` | oldest unresolved Refund provider-result age |
| `r39x_email_unknown_oldest_age_seconds` | Gauge | seconds | `environment` | oldest ZeptoMail Unknown Result age |
| `r39x_email_claim_expired_total` | Counter | events | `environment,result` | claim lease expirations / recovery result |
| `r39x_qr_security_failures_total` | Counter | events | `environment,reason_category` | key unavailable, decrypt auth failure, digest mismatch |
| `r39x_notification_missing_current` | Gauge | requests | `environment` | detected source events still missing expected Notification Request |
| `r39x_alert_delivery_failures_total` | Counter | failures | `environment,reason_category` | configured alert delivery pipeline failure |
| `r39x_observability_export_failures_total` | Counter | failures | `environment,component` | log/metric export failure excluding Audit DB persistence |

---

# Part VIII — Dashboard Contract

## 44. Dashboard general rules

All Production dashboards MUST visibly show:

- environment
- data freshness / last successful collection time
- selected time range
- aggregation interval
- active alert state

Dashboards MUST NOT show raw QR, full Email, Secret, Authorization/Cookie, provider raw payload, arbitrary request/response body, or Internal bigint ID.

Default time windows are operational defaults, not retention limits.

## 45. Required dashboard views

| Dashboard | Primary purpose | Required panels | Default time window | Breakdown | Drill-down |
|---|---|---|---|---|---|
| **System Health** | overall service/integrity health | request rate, 5xx rate, p95 latency, DB availability, provider failures, unresolved Reviews, stuck count, active alerts | 6h | service/domain/provider | Application Logs / Reliability dashboard |
| **API / Database** | request and DB bottleneck/failure | route request rate, p50/p95/p99 HTTP, API failure class, pool acquire p95/failures, statement/transaction p95, `40001`,`40P01`, lock timeout | 6h | route/operation/query_name | request log by `request_id`, DB event by operation execution |
| **Authentication / Authorization** | auth reliability and denial/anomaly | auth failures by reason, Auth Service unavailable, JWKS failures, authorization denial by operation/reason, last-admin protection | 24h | reason/operation | security logs / audit for authenticated privileged attempt |
| **Stripe / Payment / Refund** | financial flow integrity | Checkout provider calls, unknown current/age, webhook outcomes, confirmation failures, Review cases, Refund states/unknown age | 24h | payment operation/result/reason | Order/Attempt/Refund refs in restricted logs/audit |
| **Ticket / Check-in** | entitlement and event-day acceptance | issuance outcomes, QR security failures, Entry/Karaoke check-in outcomes, already-used/conflict, consistency failures | 6h | purpose/outcome | Ticket public ref / Audit Event |
| **Karaoke** | slot/hold/reservation integrity | Slot generation result, Hold current states, expiry recovery, payment-uncertain holds, Reservation cancellation, Karaoke consistency | 24h | result/state/reason | Slot/Hold/Reservation restricted log correlation |
| **Goods** | allocation/inventory/handoff integrity | purchase/allocation outcomes, inventory consistency failure, adjustment count, Handoff outcomes, unresolved Review | 24h | result/reason | Goods/Handoff Audit Event |
| **Notification / Email** | business notification delivery processing | Notification Domain State, Job Processing State, provider calls, claim expiry, Unknown current/age, missing notification, unmatched webhook | 24h | state/result | Notification/Job/Attempt public refs |
| **Webhook** | external event ingestion health/security | received, verified, duplicate, signature rejected, event rejected (Stripe, `OBS-WHK-008`), processing p95, failed/review/unmatched | 6h | provider/result | verified event/provider ref or security aggregate |
| **Reliability / Recovery** | retry/reconciliation/manual recovery health | retry/exhausted, stuck, reconciliation last success, run/item outcomes, Review unresolved/age, manual recovery outcomes | 24h | operation/failure class/recovery kind | Case ref / Recovery Execution ID |
| **Security / Privileged Operation** | security fail-closed and accountability | security fail closed, signature/CSRF/auth anomalies, privileged denials, Audit write failures, Audit event count/result | 24h | control/operation/audit type | restricted Security Logs / Audit Event |

**OBS-GEN-007:** Dashboard drill-down links MAY carry `request_id`, public refs, Audit Event ID, Consistency Review ref or Recovery Execution ID inside the restricted observability UI. They MUST NOT be embedded into public application URLs or metric labels.

---

# Part IX — Alert Contract

## 46. Alert severity / evaluation semantics

Canonical severities:

```text
CRITICAL  integrity/security or broad availability risk requiring immediate operator attention
HIGH      sustained or aging production failure requiring prompt investigation
MEDIUM    anomaly/degradation requiring investigation but not immediate paging
```

Alert rules are evaluated only for `production` unless explicitly enabled for staging validation. Development/test never pages Production operators.

For rate-based alerts, a window MUST meet both rate/threshold and minimum-event-count where specified.

### 46.1 Dedupe / cooldown

- Dedupe key: `environment + alert_rule_id + bounded_dimension_set`
- Opening notification: once when condition becomes true
- Repeat notification: at most once every **60 minutes** while unresolved for `CRITICAL`, every **4 hours** for `HIGH`, no automatic repeat for `MEDIUM`
- Resolve notification: once when condition is false for one full evaluation window
- Same alert MUST NOT page separately per request/entity/provider event ID
- A severity escalation bypasses cooldown once

**OBS-ALT-038:** Normal `CONFLICT_LOSER`, verified duplicate webhook, idempotent already-completed response, or ordinary single invalid QR scan MUST NOT page by itself.

## 47. Canonical alert rules

| Alert ID | Condition | Window / minimum | Severity |
|---|---|---|---|
| `OBS-ALT-001` API sustained 5xx | HTTP 5xx rate >= **5%** | 10m and >=100 requests | HIGH |
| `OBS-ALT-002` API severe outage | HTTP 5xx rate >= **20%** | 5m and >=50 requests | CRITICAL |
| `OBS-ALT-003` DB unavailable / pool failure | `db_unavailable + pool acquire failure >=3` | 2m | CRITICAL |
| `OBS-ALT-004` DB retry exhaustion | transaction retry exhausted >=5 | 10m | HIGH |
| `OBS-ALT-005` Auth verification unavailable | Auth Service/JWKS availability failures >=5 | 5m | HIGH |
| `OBS-ALT-006` Stripe provider degradation | Stripe `TEMPORARY_FAILURE` or `UNKNOWN_RESULT` rate >=20% | 5m and >=10 Stripe calls | HIGH |
| `OBS-ALT-007` Payment Unknown aging | oldest unresolved Checkout/Payment unknown > **10m** | 2 consecutive 1m evaluations | HIGH |
| `OBS-ALT-008` Payment Unknown terminal aging | oldest unresolved Checkout unknown >= **30m** | 1 evaluation | CRITICAL |
| `OBS-ALT-009` Refund Unknown aging | oldest unresolved Refund provider result > **30m** | 2 consecutive 5m evaluations | HIGH |
| `OBS-ALT-010` Refund manual-boundary aging | Refund provider result unresolved >= **6h** | 1 evaluation | CRITICAL |
| `OBS-ALT-011` Stripe webhook processing failure | verified Stripe webhook `FAILED_RETRYABLE` >=5 | 5m | HIGH |
| `OBS-ALT-012` Webhook consistency failure | any verified Stripe/ZeptoMail webhook enters Review/Consistency Failure | 1 event | HIGH |
| `OBS-ALT-013` QR key unavailable / crypto failure | any `KEY_UNAVAILABLE`, decrypt auth failure, digest mismatch | 1 event | CRITICAL |
| `OBS-ALT-014` Security configuration invalid | Production service not Ready due required security config/Secret/key failure | 1 readiness evaluation | CRITICAL |
| `OBS-ALT-015` Check-in consistency abnormal | any Ticket/Check-in atomicity Consistency Failure | 1 event | HIGH; 3 in 10m -> CRITICAL |
| `OBS-ALT-016` Karaoke stuck / unreleased | stuck/payment-uncertain Hold count >=1 continuously | 10m after upstream stuck predicate is true | HIGH |
| `OBS-ALT-017` Karaoke reconciliation failure | same Karaoke reconciliation operation fails 3 consecutive runs | within `max(3 × upstream cadence, 10m)` | HIGH |
| `OBS-ALT-018` Inventory inconsistency | unresolved Goods inventory counter inconsistency >=1 | continuous 5m | HIGH |
| `OBS-ALT-019` Email claim expiry anomaly | claim expiry >=5 | 10m | HIGH |
| `OBS-ALT-020` Email Unknown aging | oldest Email Unknown > **1h** | 2 consecutive 5m evaluations | HIGH |
| `OBS-ALT-021` Email Unknown review risk（22時間の照合期限の前） | oldest Email Unknown >= **21h** | 1 evaluation | CRITICAL |
| `OBS-ALT-022` Missing Notification Request | missing current >=1 | continuous 10m | HIGH |
| `OBS-ALT-023` Consistency Review aging | oldest unresolved Case > **2h** | continuous 10m | HIGH |
| `OBS-ALT-024` Consistency Review severe aging | oldest unresolved Case > **6h** | 1 evaluation | CRITICAL |
| `OBS-ALT-025` Reconciliation worker missing | `now - last_success > max(3 × upstream cadence, 5m)` | 2 consecutive 1m evaluations | HIGH |
| `OBS-ALT-026` Manual recovery repeated failure | same `recovery_kind` failure >=3 | 30m | HIGH |
| `OBS-ALT-027` Webhook signature rejection anomaly | signature rejected（`r39x_webhook_receipts_total` の `result=signature_rejected`。Stripeの `event_rejected` を含めない。`OBS-WHK-008`） >=50 | 5m | HIGH Security |
| `OBS-ALT-028` Authentication failure spike | invalid/expired/auth-required failures >=100 | 5m | MEDIUM Security |
| `OBS-ALT-029` Authorization denial spike | denials >=25 | 5m | MEDIUM Security |
| `OBS-ALT-030` CSRF rejection spike | CSRF rejections >=20 | 5m | HIGH Security |
| `OBS-ALT-031` Rate-limit activation spike | HTTP 429 >=100 OR >=20% of requests | 5m, rate branch requires >=100 requests | MEDIUM Security |
| `OBS-ALT-032` QR invalid/revoked anomaly | invalid/wrong-purpose/revoked scan outcomes >=20 | 5m | MEDIUM Security |
| `OBS-ALT-033` Privileged operation denial anomaly | authenticated Admin/Staff privileged denials >=10 | 10m | HIGH Security |
| `OBS-ALT-034` Last Administrator protection | protection activation >=1 | 1 event | MEDIUM Security |
| `OBS-ALT-035` Audit persistence failure | any required Audit Event insert failure for high-risk operation | 1 event | CRITICAL |
| `OBS-ALT-036` Observability export degraded | log/metric export failures >=10 | 10m | MEDIUM |
| `OBS-ALT-037` Alert delivery failure | configured alert delivery failure >=1 | 1 event | HIGH; delivery via independent infrastructure signal per SPEC-180 |
| `OBS-ALT-041` Rate-limit store unavailable | `store_unavailable` decisions >=1 | 1m, minimum request count なし | HIGH Security |
| `OBS-ALT-042` Rate-limit store readiness failure | `r39x_rate_limit_store_ready` が、**いずれか1つのinstanceで** 0（request量に依存しない独立probe）。直近90秒のsampleを持つinstanceだけを対象とし、APIの全instanceからsampleが欠測した場合も0として扱う | 2 consecutive 1m evaluations | CRITICAL Security |

### 47.1 Alert payload

Normal alert payload MUST contain only:

- alert rule ID / severity
- environment / service/domain
- bounded operation/provider/reason category
- aggregate count/rate/age
- dashboard/log query reference generated by observability infrastructure

It MUST NOT contain raw Email, QR, token, Secret, provider raw body, request body, stack trace, Internal ID, or individual Provider Event ID.

**OBS-ALT-039:** Entity-level investigation references are resolved after operator enters the restricted dashboard/log system; they are not pushed into broad alert destinations by default.

---

# Part X — Sampling / Redaction / Retention

## 48. Sampling

Canonical Production sampling policy:

| Event class | Sampling |
|---|---|
| Audit Event | 100%, never sampled |
| `ERROR` | 100% |
| `WARN` | 100%, except §30.1 invalid-webhook aggregation which preserves aggregate counts |
| `UNKNOWN_RESULT` | 100% |
| `CONSISTENCY_FAILURE` | 100% |
| `SECURITY_FAILURE` | 100% semantic preservation; attack-volume events may use deterministic aggregation, not sample-drop |
| Consistency Review open/dedupe/resolve/recurrence | 100% |
| manual / automatic recovery | 100% |
| Payment / Refund provider-result inconsistency | 100% |
| QR crypto failure | 100% |
| last Administrator protection / emergency recovery | 100% |
| successful high-risk mutation / Check-in / Handoff | 100% |
| normal successful API mutation | 100% |
| normal successful high-volume read INFO log | deterministic **5%** |
| HTTP Metrics | 100% request count, no sampling |
| Production DEBUG | disabled by default |

Deterministic read sampling uses a stable non-secret hash of `request_id` solely to choose sample membership; it MUST NOT alter request behavior. A canonical implementation is SHA-256 of UUID bytes and sample when unsigned first 16-bit value modulo 100 is `< 5`.

Emergency Production DEBUG may be enabled per service for at most **60 minutes** per activation and at **10%** sampling, with all redaction unchanged. Enabling DEBUG MUST itself produce a Security/Operational event. Exact configuration mechanism is `SPEC-180`.

**OBS-SEC-001:** Sampling MUST NOT be applied before determining whether an event belongs to an unsampled critical class.

## 49. Redaction / Sensitive Data allowlist

The logging model is allowlist-based. If a field is not defined by the common schema or event-specific schema, it is not emitted.

The following MUST NOT appear in Application Log, Metric, normal alert payload, dashboard, Audit Event, or Consistency Review detail:

```text
Password
password hash
access token
refresh token
Session token
Authorization header
Cookie header/value
CSRF secret/token
Neon management / Auth SMTP / OAuth credential
Database password / connection string
Stripe secret key
Stripe webhook signing secret
ZeptoMail Send Mail token / SMTP password
ZeptoMail Webhook Authentication Key
HMAC key
AES/AEAD key
raw QR token
raw QR payload
QR plaintext protected material
QR digest/HMAC input
full provider webhook raw body
card number
CVC
Payment Method secret
password reset token
email verification token
full provider response body
```

### 49.1 Personal Data

- full Email is not recorded in normal logs/Audit/Metrics/alerts.
- Notification operational UI/log correlation uses Notification/Job/Attempt refs and, where required, `SPEC-140` masked Email.
- Auth Subject is not used as normal actor identifier; Business Profile Public Reference is preferred.
- If Auth Subject correlation is required before Profile resolution, use §11 HMAC fingerprint.
- Names, addresses, phone numbers are not added because current Domain does not Canonically define them.
- raw IP is not normal log context. Optional security-only network fingerprint may be used as §30.1.

**OBS-SEC-002:** A restricted Audit/Incident view does not waive redaction. It receives more correlation identifiers, not raw credentials.

## 50. Retention policy

The following are system operational policy values, not legal retention claims and not external provider guarantees.

| Data class | Production retention | Notes |
|---|---:|---|
| sampled normal Application `INFO` logs | **30 days** | high-volume runtime diagnosis |
| Production `DEBUG` logs | **7 days** | temporary diagnosis only |
| `WARN` / `ERROR` error logs incl sanitized stack traces | **90 days** | incident diagnosis |
| Security Event logs | **180 days** | abuse / fail-closed investigation |
| Audit Events | **730 days** | operational/security accountability; separate from financial Business history |
| Metrics | **400 days** | long-term trend and seasonal comparison |
| Alert state / incident metadata | **730 days** | rule, open/resolve, aggregate evidence; no raw payload |
| temporary support export / screenshot / extracted PII | **7 days maximum** | `SPEC-140` minimum boundary |

Retention expiry MUST NOT delete Business Database financial/entitlement/check-in history whose retention is owned by upstream Database/Domain policy.

If law, contract, organizational policy or provider capability later requires longer/shorter retention, the relevant specification is versioned; this document does not fabricate such external obligations.

**OBS-SEC-003:** Audit Event retention is independent of Application Log retention and sampling.

---

# Part XI — Environment Separation

## 51. Production / nonproduction isolation

Production and nonproduction MUST separate at minimum:

- log stream/dataset
- metric tenant/dimension and alert evaluation
- alert routing
- dashboards
- Audit Event data
- Provider identifiers
- `OBS_CORRELATION_HMAC_KEY`
- Security Event dataset

Canonical environment values are `production`, `staging`, `development`, `test`.

**OBS-SEC-004:** Production Business rows, raw PII, QR protected material, Session material or Production Secret MUST NOT be copied into development/test observability data.

**OBS-SEC-005:** Nonproduction provider identifiers MUST not be correlated with Production as if they refer to the same Payment/Email operation.

**OBS-SEC-006:** Production alerts MUST not be triggered by staging/test metrics due to missing environment filter.

---

# Part XII — Observability Failure Boundary

## 52. Failure classes

| Failure | Business behavior | Required observability behavior |
|---|---|---|
| Application log sink unavailable | ordinary Business operation MAY continue if Security/Business/Audit requirements succeed | local bounded buffering if infrastructure supports; increment export failure; no secret fallback file |
| Metric exporter unavailable | Business operation continues | export failure metric/event when possible; dashboard freshness becomes stale |
| Audit persistence failure | §36: high-risk local mutation fails/rolls back; provider two-phase follows Unknown boundary | `ERROR`, audit-write failure metric/alert |
| Alert delivery failure | Business operation continues; security controls unchanged | record delivery failure in independent infra health signal; `SPEC-180` wiring |
| Dashboard unavailable | Business operation continues | logs/metrics/audit remain collected; dashboard is not authority |
| Observability correlation HMAC key unavailable | raw key MUST NOT be logged as fallback | omit optional fingerprint, emit Security/Observability failure; operation authority remains upstream Business/Provider keys |

**OBS-GEN-008:** Observability failure never authorizes Browser/React SPA direct Business Database writes, unsigned webhooks, cached roles, plaintext QR fallback, or duplicate Provider calls.

## 53. Log sink buffering boundary

Product-specific buffering is delegated to `SPEC-180`, but the logical boundary is fixed:

- Application process MUST not hold unbounded memory to preserve logs.
- Disk fallback MUST not write secrets/PII or expose a new durable store without `SPEC-180` security review.
- Backpressure from log export MUST not hold DB transactions or provider calls open beyond upstream deadlines.
- Audit Events are not routed through this lossy path; they persist in Business Database.

## 54. Alert delivery failure

Because an alert cannot reliably report failure of its own only delivery path, `SPEC-180` MUST wire alert-pipeline health to an infrastructure-level independent health signal or destination. SPEC-160 defines the event/metric semantics but not the product.

**OBS-ALT-040:** Alert delivery failure MUST NOT disable alert rule evaluation or Security Control to reduce noise.

**OBS-ALT-043:** `OBS-ALT-041` は、rate limit storeが利用できないとSecurity Controlが全面的にFail Closed（`503`）になるため、最初の `store_unavailable` で通知する。低トラフィック時（例: 毎分1〜4件の重要な管理requestが全件 `503`）でも発火し、requestの最低件数を要求しない。繰り返し通知は§46.1のdedupe / cooldownに従い、requestごとには通知しない。`OBS-ALT-042` は、requestが来ていない時間帯のstore到達不能も検知する独立したreadiness probeに基づく。`OBS-ALT-014`（security config / Secret / key不備によるreadiness失敗）はstoreへの実行時の到達不能を対象としないため、両者を読み替えない。

---

# Part XIII — Incident Investigation Contract

## 55. Investigation entry points

Incident investigation SHOULD begin with one of these safe references:

```text
request_id
Order public_ref
Checkout Attempt public_ref
Refund record / operational public ref where available
Ticket public_ref
Karaoke Reservation / Hold / Slot public_ref
Goods / Handoff public_ref
Notification Request / Email Job / Attempt public_ref
Consistency Review public_ref
Audit Event ID
Recovery Execution ID
allowlisted Provider Reference
```

The system MUST not require raw QR, raw Idempotency Key, full Email, Password, Session, or Secret to investigate an incident.

## 56. Required investigation answers

### 56.1 Order purchase → Payment Confirmation

Given an Order Public Reference, an authorized operator can determine:

1. purchase-start Operation / request correlation（§25.1 `payment.order.purchase_started`）
2. Checkout Attempt(s) and which Attempt became active
3. Provider call result or Unknown transition
4. Stripe Checkout / Event correlation if known
5. verified webhook receipt / duplicate status
6. Business Confirmation transaction result/retry
7. final Order state and any Consistency Review

### 56.2 Checkout Result Unknown

Can determine:

- exact Checkout Attempt Public Reference
- Business Cause
- same provider-idempotency fingerprint across retries
- Unknown opened time / age
- reconciliation executions
- resolved authority result or Case transition

### 56.3 Refund

Can determine separately:

- who requested Refund and with which Capability
- Refund Business Cause / provider-key fingerprint
- whether Stripe result is success/failure/unknown
- Stripe Refund ID if known
- whether local Refund Record persisted result
- whether downstream Domain cancellation completed or has a Case

### 56.4 Webhook duplicate

Can determine:

- provider
- verified Provider Event Reference
- first receipt processing result
- later duplicate receipt count/time
- whether Business effect was skipped on duplicate

### 56.5 Ticket / QR / Check-in

Can determine:

- when Ticket was issued
- QR initial provision and key version
- authorized QR rotation history without raw token
- Check-in winner
- conflict loser / already-used outcome
- response-loss convergence to existing result
- Ticket/Check-in consistency Case if any

### 56.6 Karaoke Hold

Can determine:

- Slot/Hold refs
- Hold acquired / conflict / expiry/release times
- payment-uncertain state
- late payment/reused resource issue
- Reservation confirmation/cancellation
- Slot remained `SOLD` after cancellation

### 56.7 Goods Inventory adjustment

Can determine:

- authorized actor/profile ref
- effective Role/Capability
- Goods target ref
- before/after safe counters
- fixed adjustment reason code `ADMINISTRATIVE_CAPACITY_ADJUSTMENT` (`API-ADM-GDS-005`)
- resulting consistency state

### 56.8 Notification not sent

Can determine:

- whether expected Notification Request exists
- Domain State
- Email Job Processing State
- recipient resolution result without revealing full Email
- render result
- Delivery Attempt(s)
- provider call/Acceptance/Unknown state
- claim expiry / retry / reconciliation-limit age
- verified ZeptoMail webhook correlation
- manual retry/reconciliation Audit Event

### 56.9 Consistency Review / Recovery

Can determine:

- reason code
- primary target Public Reference
- Business/Provider cause correlation
- Case opened/deduped/resolved/recurrence history
- every Recovery Execution ID
- actor/capability for manual recovery
- recovery result and post-verification evidence category

### 56.10 Security Fail Closed

Can determine:

- control category（`control_category`。§22.2）
- affected operation
- service/environment
- safe reason code
- whether Business/Provider side effect was prevented
- relevant Audit Event for authenticated privileged attempts

**OBS-GEN-009:** Investigation tooling MUST use correlation to retrieve more records; it MUST NOT solve missing correlation by broadening logs to include credentials or full request bodies.

---

# Part XIV — Traceability

## 57. System Invariant traceability

| System Invariant | Observability protection |
|---|---|
| `INV-010-01` | Order/Attempt/Provider/Review correlation preserves investigation of purchase persistence |
| `INV-010-02` | Business Cause + confirmation attempt/transaction events show duplicate prevention |
| `INV-010-03` | Ticket issuance event + target ref + duplicate convergence |
| `INV-010-04` | Slot/Hold/Reservation events + conflict/stuck/recovery metrics |
| `INV-010-05` | Check-in outcome/winner/loser Audit and metrics |
| `INV-010-06` | Notification failure/retry separated from Order confirmation |
| `INV-010-07` | Payment confirmation / entitlement completeness / Consistency Review observability |
| `INV-010-08` | actor/role/capability Audit + authorization/security events |
| `INV-010-09` | payment mismatch logs safe expected/observed amount/currency, no Client authority |
| `INV-010-10` | idempotency fingerprints, webhook duplicate, retry/unknown/reconciliation tracking |

## 58. Upstream rule traceability

| OBS group | Primary upstream trace |
|---|---|
| `OBS-GEN-*`, `OBS-COR-*` | `INV-010-*`, `FR-XFN-*`, `DI-030-*`, `API-*`, `REL-GEN-*` |
| `OBS-AUTH-*` | `FR-AUTH-*`, relevant `FR-ADM-*`,`FR-STF-*`, `AR-*`, `SEC-AUTH-*`,`SEC-AZ-*`, `REL-AUTH-*` |
| `OBS-PAY-*` | Payment/Ticket/Karaoke/Goods `FR-*`, `BR-ORD-*`, relevant `DI-030-*`, `PAY-*`, `DB-PAY-*`, `API-PUR-*`,`API-CHK-*`,`API-WHK-*`,`API-ADM-PAY-*`, `SEC-PAY-*`, `REL-PAY-*`,`REL-RFD-*` |
| `OBS-TQR-*` | Ticket/Staff `FR-*`, `BR-TKT-*`,`BR-CHK-*`, `TQR-*`, `DB-TQR-*`, Check-in/Ticket APIs, `SEC-QR-*`, `REL-TQR-*` |
| `OBS-KRK-*` | `FR-KRK-*`, `BR-KRK-*`, `KRK-*`, Karaoke API/DB rules, `REL-KRK-*` |
| `OBS-GDS-*` | `FR-GDS-*`,`FR-STF-*`,`FR-ADM-*`, `BR-GDS-*`, Goods API/DB rules, `REL-GDS-*` |
| `OBS-EML-*` | `FR-EML-*`, `BR-NTF-*`, `EML-*`, email support tables, `API-ADM-EML-*`, `SEC-EML-*`, `REL-EML-*` |
| `OBS-WHK-*` | `PAY-WHK-*`, ZeptoMail webhook `EML-*`, `API-WHK-*`, `SEC-PAY-*`,`SEC-EML-*`, `REL-WHK-*` |
| `OBS-REC-*` | `BR-ORD-010`, relevant `DI-030-*`, `DB-XFN-*`, `API-REC-*`, `ADM-REC-*`, `REL-REC-*`,`REL-ADM-*` |
| `OBS-AUD-*` | `FR-ADM-022`, `FR-XFN-024`, `AR-ROLE-*`, `PG-ADM-*`,`PG-STF-*`, `ADM-*`,`STF-*`,`OPS-AUD-*`, `SEC-ADM-*`, `REL-ADM-*` |
| `OBS-SEC-*` | `SEC-*`, `REL-SEC-*`, `FR-XFN-*` |

### 58.1 Admin / Staff Page trace

Audit events are triggered by server operation, not Page click, but the following UI families are traceable:

- `PG-ADM-*` high-risk actions → corresponding `API-*` Operation ID → `OBS-AUD-*`
- `PG-STF-*` Check-in/Handoff → `API-STF-*` → `OBS-AUD-*`
- `OPS-ACT-*` / `OPS-AUD-*` → authorization/precondition/business-result fields
- `ADM-REC-*` → Consistency Review / Recovery Execution correlation
- `API-ADM-ENT-SALES-003` / `API-ADM-KRK-SALES-003` / `API-ADM-HOF-003` / `API-ADM-REC-003〜007` → `OBS-AUD-*`
- Admin authoritative read / filter（`SPEC-110 §41 / §48.3`）、特に `API-ADM-HOF-001` / `API-ADM-HOF-002` → operation-level Application Log / Metric / correlation（Audit Eventではない。§3.1 / `OBS-AUD-013`）

Canonical化済みの `UCR-130-001〜004/006` および `UCR-150-001〜002` のoperationは上記traceの対象である。`UCR-130-005`（operational index）のみ `DEFERRED_NONBLOCKING` として残す。

---

# Part XV — Acceptance Criteria

## 59. Observability Acceptance Criteria

Implementation MUST satisfy all of the following.

1. Every HTTP request has a valid `request_id` and returns the same ID in the response boundary required by `SPEC-110`.
2. `request_id` is never used as Business Cause or Idempotency Authority.
3. Every server operation has a bounded Operation ID and one Operation Execution ID.
4. Transport/Stripe Idempotency Keys and ZeptoMail Provider Correlation Keys are never normally logged raw.
5. Idempotency correlation fingerprint uses HMAC-SHA-256, domain separation, 16-byte truncation and lowercase hex.
6. Correlation HMAC key is environment-separated and never logged.
7. Internal bigint IDs are absent from normal log/audit correlation and Client-facing observability context.
8. Public References are preferred for addressable Business entities.
9. Stripe Event/Checkout/PaymentIntent/Charge/Refund IDs are allowed only in restricted logs/audit, never metric labels.
10. ZeptoMail `request_id` / verified `webhook_request_id` are allowed only in restricted logs/audit, never metric labels.
11. Structured Application Log uses allowlisted JSON schema and event naming rules.
12. Request/response bodies are not dumped wholesale.
13. SQL text/bind parameters are not dumped wholesale.
14. Raw provider error objects/webhook bodies are not dumped.
15. DEBUG is disabled by default in Production and emergency DEBUG obeys time/sampling limits.
16. `UNKNOWN_RESULT`, `CONSISTENCY_FAILURE`, `SECURITY_FAILURE`, Review lifecycle and recovery events are unsampled.
17. High-volume successful reads use deterministic 5% sampling only after critical-class evaluation.
18. Invalid webhook floods use aggregation and full metric count rather than unlimited individual log emission.
19. Application Log and Audit Event are separate persistence classes.
20. `app.audit_events` exists as an append-only table under the explicit `SPEC-100 §44` delegation.
21. Application runtime cannot UPDATE/DELETE Audit Events.
22. Audit Event contains actor, role/capability, operation, target, request correlation, precondition and result when applicable.
23. Audit Event does not contain full row before/after JSON.
24. Role Assignment create/revoke is auditable.
25. last Administrator protection denial is auditable.
26. full Refund request/result is auditable without duplicate Provider side effects.
27. QR rotation is auditable without raw QR/token/digest.
28. Karaoke Reservation cancellation is auditable and records that Slot remains `SOLD` where relevant.
29. Goods Inventory adjustment is auditable with safe before/after counters and fixed reason code `ADMINISTRATIVE_CAPACITY_ADJUSTMENT`.
30. Goods Handoff completion is auditable.
31. Entry/Karaoke Check-in is auditable and conflict loser does not become second business effect.
32. Public Content create / update / publish / archive / restore-draft (FAQ, Announcement) and Sponsor Logo create / update / publication are auditable without copying content body, and Event update is auditable per its own Operation text; for FAQ and Announcement, a command whose target state is already the current state, and a PATCH that changes no value, record `NOOP`; a same-key replay (`SPEC-110` §46.1 items 4 and 8) writes no new Audit Event (`SPEC-110` §46.1, `UCR-110-027`).
33. Notification retry/cancel is auditable without full Email.
34. Consistency Review manual recovery is auditable with Recovery Execution ID.
35. `recovery.exception.execute` Audit identifies the exact recovery command, not only the capability.
36. Emergency Administrator recovery is auditable as `INFRASTRUCTURE_OPERATOR` and is not normal Admin UI activity.
37. Required local high-risk Audit insert is in the same Business DB transaction as the Business effect.
38. Required Audit persistence failure rolls back local high-risk mutation and does not report success.
39. Provider-side effect followed by Audit/result persistence failure becomes Unknown/reconciliation per upstream rules and does not blind-retry.
40. Audit failure is itself metric/alert visible.
41. Failure classes exactly match `SPEC-150` semantics and are not Domain State.
42. DB `40001`, `40P01`, pool timeout, statement timeout, lock timeout and constraint loser are separately observable.
43. Auth required/invalid/expired/unavailable/JWKS/profile/role/authz/ownership/last-admin cases are distinguishable without token or Email disclosure.
44. Checkout Attempt creation/retry/unknown/binding/confirmation/review is traceable.
45. Refund unknown/reconciliation/domain-cancellation separation is traceable.
46. Webhook verified duplicate/permanent rejection/correlation failure/DB failure/timeout/processing result is traceable.
47. Ticket issuance, QR provision/rotation/key version/migration/crypto failure and Check-in outcomes are traceable without raw QR.
48. Karaoke Slot/Hold/Reservation/cancellation/stuck/payment uncertainty is traceable.
49. Goods Allocation/Inventory/Handoff/adjustment/consistency is traceable.
50. Notification generation/missing repair/Job state/Attempt/ZeptoMail/Webhook/Unknown/reconciliation limit/manual recovery is traceable.
51. Metric names/types/units/allowed labels match §§39–43.
52. Metric labels never contain request/entity/user/Email/provider-event/raw URL/raw error/raw QR identifiers.
53. Every required dashboard in §45 is implementable from canonical metrics/logs/audit.
54. Every required alert in §47 has concrete threshold/window/minimum/cooldown semantics.
55. Normal Conflict Loser/idempotent duplicate does not page by itself.
56. Security alert semantics remain distinct from ordinary application failure alerts.
57. Raw QR/token/Password/Session/Access Token/Secret/Authorization/Cookie/card data never enter log/audit/metric/alert/dashboard.
58. Full recipient Email never enters normal logs/metrics/alerts/dashboard/audit.
59. Stack trace is restricted, sanitized, capped and never sent to Client/normal alert payload.
60. Retention is 30d INFO, 7d DEBUG, 90d WARN/ERROR, 180d Security, 730d Audit, 400d Metrics, 730d alert/incident metadata, 7d temporary support copy.
61. Production/nonproduction datasets, alerts, Audit and correlation keys are separated.
62. Log/Metric/Dashboard failure does not weaken Security or Business invariants.
63. Audit persistence failure obeys §36.
64. Alert delivery failure is itself observable through an independent infrastructure health path defined by `SPEC-180`.
65. Incident investigation questions in §56 can be answered without Secret/raw QR/unnecessary PII.
66. Retry counts/timeouts/reconciliation cadence/Runbooks are referenced from `SPEC-150` and not redefined.
67. `UCR-130-001〜004/006` および `UCR-150-001〜002` のoperationはCanonical化済みとしてAudit / Log contractの対象とし、`UCR-130-005` のみ未反映として扱う。
68. Canonical explicit Recovery commands（`API-ADM-REC-003〜007`）および将来Canonical化されるRecovery commandは、同じAudit / Log contractを自動的に継承する。
69. `INV-010-01〜10` and relevant `FR-*`,`BR-*`,`DI-030-*`,`AR-*`,`PAY-*`,`TQR-*`,`KRK-*`,`DB-*`,`API-*`,`EML-*`,`ADM-*`,`STF-*`,`OPS-*`,`SEC-*`,`REL-*` are traceable through §57–58.
70. No unresolved implementation-choice placeholder remains in the normative contract.
71. `consistency_review.lifecycle.changed` carries `review_lifecycle_action` (`OPEN`/`RECURRENCE`/`DEDUPE`/`RESOLVE`) with the level, result, failure class, Case reference and actor of `OBS-REC-005`〜`OBS-REC-008`; it is emitted only after the Case transaction's COMMIT is confirmed (or, for a convergence aborted by the `UNIQUE(dedupe_key)` conflict `23505` for any reason code, including `REL-AUTH-009`, after the existing Case is re-read under `REL-DB-002`), never for an unknown COMMIT or an attempt that is rolled back and retried, and never contains a raw Auth Subject, a `dedupe_key` or its fingerprint, the Case `details` or an Internal ID. The `REL-AUTH-009` path that retries to `200`/`201` emits no dedicated event (`OBS-REC-009`).
72. A purchase start Operation other than `API-PUR-ELG-001` whose Transaction A result is an Order (created, replay or convergence on an existing Order) attempts to emit exactly one `payment.order.purchase_started` per request after Transaction A commits (or ends without a write) and before any later step, with `target_type=ORDER`, the Order Public Reference, `business_cause_ref` = the Order's `purchase_cause_key`, the request's `request_id` / `operation_id` / `operation_execution_id`, the resolved actor, `is_retry=false` and `purchase_start_outcome` (`CREATED` / `REPLAY` / `CONVERGED`) decided from that request's Transaction A result (`OBS-PAY-006`〜`OBS-PAY-009`); `purchase_start_outcome` appears on no other event; it emits none for any other result (including a Cart `item_failures` rejection), carries no Checkout Attempt, Session ID, Checkout URL, item, quantity, amount, Idempotency-Key value, key digest or request digest, and a failure to write it changes neither the response nor the Checkout start.
73. Every `security.fail_closed.triggered` carries exactly one `control_category` from §22.2, assigned by `OBS-SEC-010`, and `r39x_security_fail_closed_total` uses the same value as its `control` label. Its `operation_id` and the metric's `operation` label are the same Operation ID or §9.1 internal key, assigned by `OBS-SEC-011`. Signature and timestamp rejections follow the §30.1 aggregation while the metric still counts every rejection (`OBS-SEC-012`). A Stripe `livemode` that does not match the Stripe mode of the environment (`SPEC-180` §30), a Stripe webhook verification input that is not raw bytes, a payload that cannot be parsed as JSON after signature verification, an Event that does not satisfy the provider event shape after signature verification, and an Event whose top-level `account` is neither absent nor null (`SPEC-070` §8) each emit `security.fail_closed.triggered` with `webhook_signature` on every occurrence outside the §30.1 aggregation, with `level=ERROR` and `result=REJECTED`; the `livemode` mismatch and the JSON, shape and `account` failures carry `failure_class=SECURITY_FAILURE` (the JSON, shape and `account` failures with `error_code=WEBHOOK_EVENT_INVALID`), and the raw-bytes failure carries `failure_class=null` and `error_code=UNEXPECTED_INTERNAL_ERROR` (`OBS-SEC-012`). The HTTP response of the `livemode` mismatch, the JSON failure, the shape failure and the `account` failure is `SPEC-110` §32 step 5 (`400 WEBHOOK_SIGNATURE_INVALID`, no Receipt).
74. A `security.fail_closed.triggered` for a request to the `SPEC-110` §23.1 `/auth/*` routes uses `HTTP.UNMATCHED_ROUTE` as its `operation_id` and as the `operation` label of `r39x_security_fail_closed_total` (§9.1, `OBS-SEC-011`); no other event uses that value for these requests (`ratelimit.decision.completed` still omits `operation_id` under §24.1); a missing Identity in the restricted view is `email_verification` (§22.2). Each readiness evaluation records every failing item exactly once by the §22.3 classification: security items as `security.fail_closed.triggered` with `security_configuration`, rate limit store connection / script failures with `rate_limit`, both under `READINESS.SECURITY_CONFIGURATION`; DB unavailability as `db.availability.failed`; every other item as `health.readiness.failed` without `operation_id`; the item is a fixed `READINESS_*` `error_code`, except that an unexpected exception of the readiness check that cannot be attributed to an item is recorded as `health.readiness.failed` with `error_code=UNEXPECTED_INTERNAL_ERROR` (`OBS-SEC-013`). Worker host failures outside item processing emit `worker.host.failed` with one of the §22.4 `error_code` values; a `JOB_FAILED` carries the job's `operation_id` and the `operation_execution_id` that the host generated when that job execution started and that the job's run-level events also carry; a shutdown deadline overrun emits `reliability.timeout.occurred` (`OBS-REC-010`). Stripe Checkout Session and Refund lookups, and Checkout Session expire calls (`SPEC-150` `REL-PAY-016`), emit `payment.checkout.provider_call` / `refund.provider_call` once per call, including success (`OBS-PAY-010`); an expire rejection for a Session that is not open is `PERMANENT_FAILURE` and a concurrent-idempotent `409` is `UNKNOWN_RESULT`. Both events, for creation, lookup and expire, use `level=INFO` on success, `WARN` for `TEMPORARY_FAILURE`, `UNKNOWN_RESULT` and `PERMANENT_FAILURE`, and `ERROR` for an unclassifiable unexpected internal exception; retry exhaustion and Review are recorded by `reliability.retry.exhausted` and the Review events, and credential defects detectable from configuration (a missing required Secret or Stripe reconciliation credential) by the §22.3 readiness security items, not by raising the level of these events; readiness does not require a live request to Stripe (`SPEC-180` `INF-HLT-003`), so its detection of a credential that Stripe rejects at runtime is not guaranteed, and such a rejection is observed as `PERMANENT_FAILURE` (`WARN`) on these events and in `r39x_provider_calls_total`, and no §47 alert covers it (`OBS-PAY-010`). None of these Worker host or lookup failures emits `security.fail_closed.triggered`.
75. Every attempt of a `SPEC-150` `REL-DB-001` automatic transaction retry within one server operation of an HTTP request carries the same `operation_execution_id` and is distinguished by `attempt_number`. An automatic transaction retry within a worker item, a reconciliation item or the initial data seed (`PROVISION.INITIAL_DATA_SEED`) gets a new `operation_execution_id` for each attempt, and a Client resend or replay and a re-execution of a worker item or reconciliation item start a new execution with a new `operation_execution_id` (§9.2).
76. An API / Worker process that fails and exits after startup Security Configuration validation succeeded and before it starts accepting requests or jobs (including the API HTTP listen) emits exactly one `process.startup.failed` before it exits, with `level=ERROR`, `result=FAILED`, `failure_class=null`, no `operation_id` / `operation_execution_id` / `request_id`, the validated `environment`, and a fixed `STARTUP_*` `error_code` per startup step or `UNEXPECTED_INTERNAL_ERROR` when the step cannot be identified; it carries no exception message, stack, cause, configuration value or Secret, never emits `security.fail_closed.triggered` and changes no exit code (`OBS-REC-011`). A startup Security Configuration validation failure emits exactly one `security.fail_closed.triggered` under `STARTUP.SECURITY_CONFIGURATION` from the API and from each Worker, even when the logger cannot be built, with every §15 required field and no `error_code`; its `environment` is null unless `APP_ENV` and `EXPECTED_OBSERVABILITY_ENV` are both canonical values and equal (`OBS-SEC-014`). These two events, the section 22.3 readiness failure events and `worker.host.failed` carry the section 19.2 per-process actor: `GUEST` for the API, `SYSTEM_WORKER` for the Email Worker and `SCHEDULED_RECONCILIATION` for the Reconciliation Worker, each with `actor_ref=null` (`OBS-COR-012`).
77. A Stripe webhook request whose signature was verified records `signature_secret_slot` (`CURRENT` / `PREVIOUS`) on its `webhook.stripe.*` events and on the `security.fail_closed.triggered` of a rejection after signature verification; the value is not stored in `app.webhook_receipts` and is not a Metric label (`OBS-WHK-005`).
78. A Public Content administration mutation that ends in `SPEC-110` `API-ADM-READ-004` `500` (a stored value that fails the response schema, or two or more Events) leaves no Audit Event: the same-transaction Audit is rolled back and no Audit is written in a separate transaction.
79. `API-ADM-ENT-SALES-003` records its Audit Events as §37 (`UCR-160-008`): a committed change and a no-change success in the business transaction with only the §35 values (changed field names, `sale_control_state` before/after, `sales_capacity` before/after and the locked `held_quantity` / `committed_quantity`), never the name, description, price, currency or time values; a `409 STATE_CONFLICT` or `422 DOMAIN_RULE_VIOLATION` after authorization as `PRIVILEGED_OPERATION_DENIED` in a short dedicated transaction; no Audit Event for a replay.
80. Sponsor Logo administration mutations (`SPEC-110` `API-ADM-CNT-019`〜`021`) write their `PRIVILEGED_OPERATION` Audit Event in the same transaction as the change, with `target_type=PUBLIC_CONTENT`, the `logo_ref`, the Publication State before/after and the changed field names only; a PATCH whose values are all unchanged records `NOOP` with empty `changed_fields` in the transaction that locked and judged the row, together with the Transport Idempotency record, and an Audit insert failure rolls both back; a rejection after authorization (`400`, `404`, `409`, `422`, `503`) and a same-key replay write no Audit Event; no display name, URL, Idempotency-Key or `expected_updated_at` value is copied into Audit or logs (`SPEC-110` §47.1, `UCR-110-032`).
81. The five `webhook.stripe.*` events of §30.2 (`signature_verified`, `received`, `duplicate`, `processing_completed`, `correlation_failed`; not `rejection_aggregate`, which follows §30.1) carry the `OBS-WHK-006` fields and only the `OBS-WHK-007` combinations of level, result, failure class and error code: one `signature_verified` per request that passes `SPEC-110` §32 step 5, then, when the answer is decided, either one `duplicate` or one `processing_completed`, never both (a duplicate found after the hard deadline answered emits nothing more), with one `received` when Business processing starts, before `processing_completed` unless the hard deadline answered first, plus one `correlation_failed` only when the Receipt becomes `REVIEW_REQUIRED` because the Event cannot be related to a canonical row (`SPEC-150` `REL-WHK-010` for `checkout.session.completed`, `REL-WHK-011`) or the final `condition` chosen under the lock is `SESSION_CORRELATION_MISMATCH` (not when it became `BINDING_NOT_ACTIVE`), including when the result of that COMMIT stays unknown; a `checkout.session.expired` without a Payment Binding is `IGNORED` and emits none, and neither does any other Review condition. An unsubscribed Event type is recorded as `UNSUBSCRIBED`, the expected and observed amounts and currencies appear on the `processing_completed` of every request that judged `SESSION_AMOUNT_MISMATCH` / `SESSION_CURRENCY_MISMATCH` from the Stripe lookup, whatever its result (a hard deadline response and an unknown COMMIT included), and nowhere else, no raw body, signature, Secret, URL, metadata value or customer data is logged, and the Stripe `result` labels of the webhook metrics are the `OBS-WHK-008` set.

---

# Part XVI — Upstream Change Requests

## 60. 上流仕様変更要求

本仕様書の作成時点で、新規Upstream Change Requestは発行しない。

理由:

- `SPEC-100 §44` がSPEC-160による専用append-only Audit table追加を明示的に委譲している。
- Audit/Event/Metric/Alert/Retention/Correlationは上流から本仕様へ明示委譲されている。
- 本書は既存Domain State、API endpoint、Capability、retry/reconciliation ruleを追加・変更していない。
- `UCR-130-001〜004/006`、`UCR-150-001〜002` はCanonical化済みであり、`UCR-130-005` のみ未反映として存在しないoperationを発明していない。

Canonical化済みのRecovery command（`API-ADM-REC-003〜007`）は、本書の `OBS-AUD-011`、`OBS-AUD-012`、`OBS-REC-*`、Correlation、Metric、Alert contractをそのexact Operation IDへ適用する。SPEC-160側でgeneric Recovery APIを追加しない。

### UCR-160-009 — INCORPORATED（v2.22.0）

- 対象: SPEC-160（§30.1 の1、§30.2（新設。`OBS-WHK-006`〜`008`）、§45 のWebhookの行、§47 の `OBS-ALT-027`、§59 の81）。関連: `SPEC-150` `REL-PAY-018`・`REL-WHK-010`・`REL-WHK-011`、`SPEC-110` §32。
- 現在の仕様（改訂前）: §30 は6つのevent名と、検証済みのrequestの必須の項目を挙げるが、event type・duplicate・処理結果の項目名と型、出力の時点、結果ごとの `level`・`result`・`failure_class`・`error_code` を定めていなかった。`OBS-PAY-003` の期待値と観測値の項目名、§42 のWebhookのmetricの `result` labelの値、§25 の `payment.webhook.*` と §30 の関係もなかった。§14 はevent固有の項目をallowlistで検証するため、名前のない項目は出力できない。
- 要求する変更（決定）: Stripe Webhookについて、項目（`OBS-WHK-006`）、出力の時点と値（`OBS-WHK-007`）、metricの `result` label（`OBS-WHK-008`）を定める（プロジェクト所有者の決定、2027-01-01。`SPEC-000` §8）。金額・通貨の期待値と観測値は、食い違いを判定したrequestの `processing_completed` に、結果を問わず出力し、soft budgetを過ぎてから得た照会の結果では判定しない（同日の決定）。この決定の目的（判定した値を必ず出力する）を満たすため、soft budgetは結果を得た時点ではなく、判定を始める時点で確かめる。metricでは、signature検証の成功の後の拒否など §30.1 の集約の対象外の拒否を `signature_rejected` から分けて `event_rejected` とし、`OBS-ALT-027` に含めない（プロジェクト所有者の決定、2027-01-02）。logの `error_code` に `PAYMENT_BINDING_UNRESOLVED`、`REFUND_RECORD_UNRESOLVED`、`DATABASE_CONSTRAINT_VIOLATION`、`PROCESSING_BUDGET_EXCEEDED`、`PAYMENT_STATE_UNCONFIRMED`、`ORDER_STATE_CHANGED` を加える（応答のerror codeではない）。
- 理由: `OBS-WHK-003` は、DBの失敗・timeout・再試行・処理済み・無視・不整合を区別できることを求める。名前と値を決めないと、route（`API-WHK-001`）を登録しても必須の項目を出力できず、実装がtaxonomyを決めることになる。Caseのない `REVIEW_REQUIRED` には `condition` もreason codeもないため、原因を区別する値が要る。`SPEC-150` §43 の `WEBHOOK_CORRELATION_UNRESOLVED` はCaseのreason codeで、`REL-WHK-010` が使わないと定めるので流用しない。
- 検討した別案: (1) `error_code` だけで結果を表す案。`PROCESSED` と `IGNORED` を区別できないため採らなかった。(2) event名に結果を入れる案。§16 の命名と `OBS-LOG-003` の趣旨に合わないため採らなかった。(3) §15 の共通項目に加える案。1つの系統のeventだけの項目であり、§22.1・§24.1 と同じくevent固有とした。(4) 購読しないtypeの元の値を出力する案。値の集合が有限でないため採らなかった。(5) 金額・通貨の値を、Reviewのcommitを確認したときだけ出力する案。hard deadlineで応答した後のcommitと、COMMITの成否が不明の場合に値が失われるため採らなかった。(6) 値を `consistency_review.lifecycle.changed` に出力する案。COMMITの成否が不明の場合は出力されず（`OBS-REC-007`）、同eventの項目を増やすことになるため採らなかった。(7) §30.1 の集約の対象外の拒否を、`r39x_webhook_receipts_total` で数えない案。受信の総数（拒否を含む。§42）から抜けるため採らなかった。
- 変更しない場合の影響: Webhookの重複、保存の失敗、不整合が `http.request.completed` のstatusでしか見えない。
- 影響を受ける可能性がある仕様書: `SPEC-150`（`REL-PAY-018` の観測の箇条に参照を加え、`REL-PAY-018` の1・`REL-PAY-019`・Acceptance 62に、soft budgetを過ぎてからは判定も業務のtransactionの開始もしないことを加えた）、`SPEC-170`（§55 のTest。同じ変更で改めた）、`SPEC-120`（ZeptoMailのWebhookの項目と値は範囲外として残す。変更不要）、`SPEC-110`・`SPEC-140`（応答とredactionの規則は変えない。変更不要）。
- 範囲外として残す事項: `SPEC-150` §27 の内部retryと §42 の照合workerが同じReceiptを再処理するときの、eventの出し方・`operation_id`・metricの数え方。それらを実装する前に定める。`webhook.stripe.rejection_aggregate`（§30.1）の `rejected_count` 以外の項目と、`level`・`result` などの値も、集約を実装する前に定める。
- 反映: 本改訂（v2.22.0）で §30.2 と §59 の81を追加し、§30.1 の1、§45、`OBS-ALT-027` の数える範囲を明記した。新しいevent名、metric、alert、Audit、応答のerror codeは追加しない。

### UCR-110-032 — INCORPORATED（SPEC-110起票、v2.20.0）

- 対象: SPEC-160（§37 の表のSponsor Logoの行、§59 の80）
- 要求する変更（決定）: Sponsor Logoの管理mutation（`API-ADM-CNT-019`〜`021`。値が変わらないPATCHのNOOPを含む）のAuditの内容（`before_state`・`after_state`、実際に値が変わったFieldだけの `changed_fields`、`audit_result` の `COMMITTED`・`NOOP`）を定め、PATCHのNOOPの記録とAuditを、lockして判定したtransactionで書く。authenticated rejectionはCapabilityの拒否（§36.3）を指し、認可を通った後の `400`・`404`・`409`・`422`・`503` ではAuditを書かない。同じkeyのreplayは新しいAuditを書かない（プロジェクト所有者の決定、2026-12-29。`SPEC-000` §8）。
- 反映: 本改訂（v2.20.0）で §37 の表のSponsor Logoの行を変更し、§59 の80を追加した。§36.1 の一覧は既にSponsor Logoを含むので変えない。`target_type=PUBLIC_CONTENT`、`audit_result`（`COMMITTED`・`NOOP`）、`changed_fields`、`before_state`・`after_state` は既存のschema（§32・§33）の値で、新しいevent名、列、metric、alertは追加しない。名称・URLの値、Idempotency-Key、`expected_updated_at` の値は記録しない（`OBS-AUD-006`）。要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-032` に記録した。

### UCR-110-030 — INCORPORATED（SPEC-110起票、v2.19.0）

- 対象: SPEC-160（§36.1、§37 の表のEventの行）
- 要求する変更（決定）: Eventの公開情報の更新（`API-ADM-CNT-002`。値が変わらないPATCHのNOOPを含む）を、更新と同じtransactionで `PRIVILEGED_OPERATION` のAuditを書く必須の対象とし、Auditの書込みが失敗したらrollbackする（プロジェクト所有者の決定、2026-12-27。`SPEC-000` §8）。認可を通った後の `400`・`404`・`409`・`422` ではAuditを書かない。同じkeyのreplayは新しいAuditを書かない。
- 反映: 本改訂（v2.19.0）で §36.1 の一覧と §37 の表のEventの行を変更した。`target_type=PUBLIC_CONTENT`、`audit_result`（`COMMITTED`・`NOOP`）、`changed_fields` は既存のschema（§32・§33）の値で、新しいevent名、列、metric、alertは追加しない。Fieldの値、Idempotency-Key、`expected_updated_at` の値は記録しない（`OBS-AUD-006`）。要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-030` に記録した。

### UCR-160-008 — INCORPORATED（v2.21.0）

- 対象: SPEC-160 §35（Before / after allowlist）、§37（Required Audit operations）の `API-ADM-ENT-SALES-003` の行、§59。関連: `SPEC-110` §48.1 `API-ADM-ENT-SALES-003` のAudit、`OBS-AUD-012`、§36.3。
- 現在の仕様（改訂前）: §37 は `API-ADM-ENT-SALES-003` のrequired correlationに「before/after capacity safe counters」を挙げていたが、§35 のallowlistに本Operationの行がなく、§33.1 は `safe_change_summary` を §35 で許された値に限っていた。どのcounterを記録するか、`before_state` / `after_state` に何を入れるか、値が変わらない要求と拒否をどう記録するかが定まっていなかった。`SPEC-110` §48.1 のAuditはcounterを挙げていなかった。PR-L2-6（`API-ADM-ENT-SALES-003` の実装）の計画で、Testの期待値（`SPEC-170` §27.1「Audit Event correlation」）を仕様から決められないと分かった。
- 要求する変更（決定）: (1) §35 に行を足す。changed field names（値は含めない）、`before_state` / `after_state` = `sale_control_state`、`sales_capacity` の変更前・変更後、lockした時点の `held_quantity`・`committed_quantity`。名称・説明・価格・通貨・期間の値は含めない。(2) 値が1つも変わらない成功は `audit_result=NOOP`、`changed_fields` は空とする。同じ `Idempotency-Key` のreplayでは記録しない。(3) 認可の後の `409 STATE_CONFLICT` と `422 DOMAIN_RULE_VIOLATION` は、業務のtransactionの後に短い専用transactionで `PRIVILEGED_OPERATION_DENIED` / `REJECTED`、`precondition_result=FAILED`、`target_ref`=offering ref、`reason_code`=応答のerror codeとして記録する。定員の `422` では (1) のcounter（`sales_capacity` のafterは要求した値）も記録する。Capability不足の `403` は `reason_code=CAPABILITY_DENIED`、`target_ref=null` とする。`400`・`404`・`429`・`503` のためにAuditを新たに書かない（commitの成否が不明な `503` では、commitが成立していれば同じtransactionのAuditは確定しており、残す）。(4) `SPEC-110` §48.1 のAuditの行を本節に従うものとする。
- 理由: §37 と §33.1・§35 を同時に満たせず、Testの期待値を仕様から決められなかった。`held_quantity`・`committed_quantity` がないと、定員の変更が既存の確保を下回らなかったことをAuditから確かめられない。値の変わらない再送をAuditの `COMMITTED` と区別するため、`NOOP` とする。
- 検討した別案: (A) counterを記録しない（§37 に反する）。(B) `sales_capacity` だけを記録する（上の確認ができない）。(C) `409` / `422` をAuditしない（`OBS-AUD-012` の「authenticated rejection」に反する）。いずれも採らなかった。
- 変更しない場合の影響: 実装ごとにAuditの中身が決まり、§33.1 のallowlistが崩れる。
- 影響を受ける可能性がある仕様書: `SPEC-110`（§48.1 のAuditの文言。`UCR-110-028` と同じ改訂で改めた）、`SPEC-170`（§27.1 のTest。本文の変更は不要）、`SPEC-130`（変更不要）。
- 反映: 本改訂（v2.21.0）で §35 の行、§37 の `API-ADM-ENT-SALES-003` の行と記録の範囲の段落、§59 の79を追加・変更した。新しい `audit_event_type`・`audit_result`・`target_type`・event名・metric・alertは追加しない。(1)〜(3) は利用者の判断による（2026-12-26。`SPEC-000` §8）。

### UCR-110-031 — INCORPORATED（SPEC-110起票、v2.16.0）

- 対象: SPEC-160（§37、§59 の78）
- 要求する変更（決定）: Public Contentの管理mutationが `SPEC-110` §41 `API-ADM-READ-004` の `500`（保存値が応答schemaを満たさない、またはEventが2件以上）で終わった場合は、§37 のimportant failureとして扱わず、別のtransactionでもAuditを書かない（プロジェクト所有者の決定、2026-12-27。`SPEC-000` §8）。
- 反映: 本改訂（v2.16.0）で §37 の表の後の段落と §59 の78を追加した。新しいevent名、列、metric、alertは追加しない。要求・理由・別案の記録は `SPEC-110` の `UCR-110-031` を正とする。

### UCR-110-027 — INCORPORATED（SPEC-110起票、v2.17.0）

- 対象: SPEC-160（§36.1、§37、§59 の32）
- 要求する変更（決定）: FAQ・Announcementの管理mutation（作成・PATCH・`publish`・`archive`・`restore-draft`）を、業務更新（既に目標Stateの命令と、値が変わらないPATCHのNOOPでは記録の書込み）と同じtransactionで `PRIVILEGED_OPERATION` のAuditを書く必須の対象とし、Auditの書込みが失敗したらrollbackする（プロジェクト所有者の決定、2026-12-26）。Eventの更新（`API-ADM-CNT-002`）とSponsor Logoの作成・更新・公開状態の変更（`API-ADM-CNT-019`〜`021`）は、それぞれの本文（`SPEC-110` §46、§47.1）が既にAuditを求めており、§37 の表に加えた。§36.1 の同一transactionの対象には、Logoは含め、Eventは含めない（Eventを同じtransactionにするかはL2-5aの `UCR-110-030` が扱う）。認可を通った後の `400`・`404`・`409` ではAuditを書かない（authenticated rejectionはCapabilityの拒否〔§36.3〕を指す）。同じkeyのreplayは新しいAuditを書かない。
- 反映: 本改訂（v2.17.0）で §36.1 の一覧、§37 の表、§59 の32を変更した。`target_type=PUBLIC_CONTENT`、`audit_result`（`COMMITTED`・`NOOP`）、`changed_fields`、`before_state`・`after_state` は既存のschema（§32・§33）の値で、新しいevent名、列、metric、alertは追加しない。本文の値、Idempotency-Key、`expected_updated_at` の値は記録しない（`OBS-AUD-006`）。要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-027` に記録した。

### UCR-150-010 — INCORPORATED（SPEC-150起票、v2.14.0）

- 反映: `OBS-PAY-010` と §59 の74に、Checkout Sessionの失効（`SPEC-150` `REL-PAY-016`）を `payment.checkout.provider_call` で呼出し1回につき1件記録することと、その `failure_class` と `level` の扱いを加えた。Stripe idempotency keyは §11 のとおりrawで出力しない。新しいevent名、項目、metric、alertは追加しない。要求・理由・検討した別案は `SPEC-150` §67 `UCR-150-010` に記録した。

### UCR-120-001 — INCORPORATED（v2.13.0。SPEC-120起票）

- 対象: SPEC-160（§2〜§5、§9.1のOperation ID、§11のfingerprint domain、§12、§15・§33.1の `provider` 値、§16、§19.1の `EXTERNAL_PROVIDER`、§22.3、§29、§30、§36.2、§42、§43、§47、§49、§56.8、§58、§59）
- 要求する変更（決定）: Email ProviderをResendからZoho ZeptoMailに変えた（`SPEC-120` §61。プロジェクト所有者の決定、2026-11-17）。`provider` の値 `RESEND` を `ZEPTOMAIL`、Operation ID `RECON.RESEND_UNKNOWN` / `RECON.RESEND_WEBHOOK` を `RECON.ZEPTOMAIL_UNKNOWN` / `RECON.ZEPTOMAIL_WEBHOOK`、event `webhook.resend.*` を `webhook.zeptomail.*`、fingerprint domain `r39x/obs/v1/resend-idempotency` を `r39x/obs/v1/zeptomail-correlation` にした。Audit schemaの列 `provider_idempotency_fp` は既存のmigrationとの互換のため名前を変えず、ZeptoMailではProvider Correlation Keyのfingerprintを入れる。23時間safe cutoffの削除（`SPEC-120` §25.1）に合わせ、`email.unknown.cutoff_warning` を `email.unknown.review_warning`（`review_state`）にし、`OBS-ALT-021` を22時間の照合期限の前の警告にした（閾値21時間は変えない）。版はMINORとした（`SPEC-000` §7.2。利用者の決定、2026-12-09）。
- 理由: ZeptoMailにはIdempotency Keyが無く、Email AttemptはProvider Correlation Key（`client_reference`）で相関する。Resendの名前のままでは、実装が別のProviderの値を記録する。
- 影響を受ける可能性がある仕様書: `SPEC-120`、`SPEC-150`（改訂した）。
- 反映: 本改訂（v2.13.0）。新しいmetric・alert・Audit列は追加していない。`webhook.zeptomail.*` に加えて記録する `mailagent_key` の不一致は、既存の `webhook.<provider>.processing_completed` の結果（receiptの `IGNORED`）で表し、新eventを追加しない。
- 残作業: 実装（`packages/observability`、`packages/db` の `AUDIT_PROVIDERS` とOperation ID、`packages/security` のfingerprint domain、`packages/application`）とそのTestはL3-1aで行う。

### UCR-070-003 — INCORPORATED（SPEC-070起票、v2.12.0）

- 反映: `OBS-SEC-012` に4（トップレベルの `account` が欠落・nullのいずれでもないEvent。値は2と同じ）を加え、§22.2 の `webhook_signature` の行、§59 の73、`OBS-WHK-005` の参照を合わせた。新しいevent名、error_code、metric、alertは追加しない。要求・理由は `SPEC-070` §55 `UCR-070-003` に記録した。

### UCR-180-009 — INCORPORATED（SPEC-180起票、v2.12.0）

- 反映: 本改訂（v2.12.0）で §30（verified requestの必須項目に `signature_secret_slot`、`OBS-WHK-005`）と §59 の77を追加した。`SPEC-140` §46.1 の「どちらで検証成功したか」の置き場所をlogの項目とし、Webhook Receiptの列・snapshot、Metric labelには置かない。新しいevent名、metric、alertは追加しない。要求・理由・検討した別案は `SPEC-180` §81 `UCR-180-009` に記録した。

### UCR-140-005 — INCORPORATED（SPEC-140起票、v2.12.0）

- 反映: 本改訂（v2.12.0）で §22.2（`webhook_signature` の行、`OBS-SEC-012`）と §59 の73を変更した。`livemode` の不一致の基準をProduction configurationから当該環境のStripe mode（`SPEC-180` §30）に改め、`OBS-SEC-012` の2・3と `livemode` の不一致の応答の参照先を `SPEC-110` §32 手順5とした。level・result・failure_class・error_code、§30.1 の集約の対象外であることは変えない。新しいevent名、metric、alertは追加しない。要求・理由・検討した別案は `SPEC-140` §101.11 に記録した。

### UCR-160-007 — INCORPORATED（v2.11.0）

- 対象: SPEC-160（§17、§22.2 の `webhook_signature` の行と `OBS-SEC-012`、§25 の `OBS-PAY-010`、§59）
- 現在の仕様（改訂前）: §22.2 の `webhook_signature` の行は、出力する失敗をsignatureの欠落・不正、tolerance外、Production configurationと一致しない `livemode` に限り、§22.2 の末尾は表にない値の出力を禁じていた。Stripe Webhookのverifierは、これらのほかに (a) signature検証の入力がraw bytesでない、(b) signature検証の成功の後にpayloadをJSONとして読めない、(c) signature検証の成功の後にEventがprovider eventの形（Event ID、`object=event`、type、created、booleanの `livemode`、`data.object`）を満たさない、の場合もEventを受け付けない（Fail Closed）。これらを記録するeventと値は本文になかった（§30 の `webhook.<provider>.permanent_rejection` は名前だけで、項目・値・応答が定まっていない）。§17 は、Providerの呼出しが恒久的に失敗した場合（Stripeの作成・照会の401・403・404等）のlevelを定めておらず、`OBS-PAY-010` は照会のlevelを §17 に委ねていた。`OBS-SEC-012` は `livemode` の不一致を毎回出力するとしていたが、その本eventのlevelは、§17 の「Security Configuration invalid」（`ERROR`）と「ordinary authorization / CSRF / signature rejection」（`WARN`）、§30.1 の2の個別の `WARN` のどれにも読めた。
- 要求する変更（決定）: (1) §22.2 の `webhook_signature` の行の「出力する失敗」に、Stripe Webhookの (a)〜(c) を加える。`OBS-SEC-012` で (a)〜(c) を §30.1 の集約の対象外とし、毎回出力する。値は、(a) `level=ERROR`、`result=REJECTED`、`failure_class=null`、`error_code=UNEXPECTED_INTERNAL_ERROR`、(b)(c) `level=ERROR`、`result=REJECTED`、`failure_class=SECURITY_FAILURE`、`error_code=WEBHOOK_EVENT_INVALID` とする。(2) `OBS-PAY-010` に、Stripeの `payment.checkout.provider_call` と `refund.provider_call`（作成と照会）のlevelを、成功は `INFO`、`TEMPORARY_FAILURE`・`UNKNOWN_RESULT`・`PERMANENT_FAILURE` は `WARN`、分類できないunexpected internal exceptionは `ERROR` とすると加える。retryの尽き、Reviewは、それぞれ `reliability.retry.exhausted`、Reviewのeventで記録する。credentialの不備のうち構成から検出できるものは §22.3 のreadinessのsecurity項目で記録する。Stripeが実行時にcredentialを拒否した場合は、readinessがStripeへのlive network requestを必須にしない（`SPEC-180` `INF-HLT-003`）ためreadinessによる検出は保証されず、本eventの `PERMANENT_FAILURE`（`WARN`）とmetricで観測する。(3) `OBS-SEC-012` の `livemode` の不一致の本eventを、`level=ERROR`、`result=REJECTED`、`failure_class=SECURITY_FAILURE` と明記する。(4) §17 から (1)〜(3) のlevelの定めを参照し、§59 の73・74に対応する文を加える。
- 理由: verified Event IDは重複判定のauthority（`SPEC-140` `SEC-PAY-008`）であり、形の崩れたEventを受け付けないことはWebhookの検証のFail Closedである。§22.2 に値がないため、実装は記録しないか、表にない値を出すかのどちらかになっていた（UCR-160-001 の実装のPR-C、PR #149）。signature検証の後の崩れはStripeのAPI versionや設定の変化を示し、`livemode` の不一致（`OBS-SEC-012`、`OBS-WHK-004`）と同じく運用者の対応を要する。(a) は呼出し側の欠陥であり、§15 のunexpected errorに当たる。照会のlevelは `OBS-PAY-010` が §17 に委ねていたが、§17 に恒久的な失敗の行がなく、作成と照会でlevelが分かれうる。呼出し1回のeventは最終結果ではなく、retryの尽きとReviewは既存のeventで記録される。Stripeが実行時にcredentialを拒否した場合はどの既存のeventにも当たらないが、alertはmetricに基づき、logのlevelでは発報しない（§47）ため、levelを `ERROR` にしても検知は変わらない（PR #150 のレビューで、readinessがこの場合を検出すると読める文言を指摘された）。`livemode` の不一致は、signature検証が成功した後の構成の不一致であり、§17 の「Security Configuration invalid」に当たる（PR #149 のレビューで、本文が2通りに読めると指摘された）。
- 変更しない場合の影響: (a)〜(c) のWebhookの拒否が記録されないか、実装ごとに異なる値で記録され、metric `r39x_security_fail_closed_total` の `control` labelと §56.10 の調査に入らない。StripeのAPI versionの変化に気づけない。Stripeの作成・照会の401・404等のlevelと、`livemode` の不一致のlevelが実装ごとに異なる。なお、本改訂の後も、Stripeが実行時にcredentialを拒否したことを知らせるalertはない（`OBS-ALT-006` は `PERMANENT_FAILURE` を対象としない）。このalertの要否は別のUCRで扱う。
- 影響を受ける可能性がある仕様書: `SPEC-140`（§49、§50。拒否の条件を変えないため改訂しない）、`SPEC-110`（`API-WHK-001` の応答。(a)〜(c) の応答は定めない。Webhookのrouteの実装で確認する）、`SPEC-150`（§8、§9。分類とdeadlineを変えないため改訂しない）、`SPEC-170`（試験。実装PRでTest Caseを追加する）。
- 反映: 本改訂（v2.11.0）で §17（`OBS-PAY-010` と `OBS-SEC-012` の参照）、§22.2（`webhook_signature` の行、`OBS-SEC-012`）、§25（`OBS-PAY-010`）、§59 の73・74を変更・追加した。新しいevent名、項目、拒否条件、HTTP status、`SPEC-110` の応答のerror code、Domain State、API、Capability、§9.1 のinternal key、metric、alertは追加しない。追加するのは、logの `error_code` の値 `WEBHOOK_EVENT_INVALID` だけである。(1)〜(3) の分類と値は、利用者の判断による（2026-12-09。`SPEC-000` §8）。
- 検討した別案: (1) (b)(c) をSecurity Controlの失敗とせず、§30 の `webhook.stripe.permanent_rejection` の意味・項目・値と `API-WHK-001` の応答をUCRで定める。`SPEC-110` の改訂を要し、Webhookのrouteの実装と一緒に決めることになるため採らなかった。(2) UCRを出さず、(a)〜(c) を記録しない。仕様にない値を出さないが、Webhookのmountの前に誰かが決める必要が残るため採らなかった。(3) Stripeの作成・照会の401・403だけを `ERROR` とする（StripeがSecretを拒否したことを §17 の「required Secret unavailable」と読む）。merge済みの作成側の実装の変更を要し、alertはlogのlevelでは発報しないため検知も変わらないので採らなかった。(4) 照会のlevelを本文に書かず実装の判断とする。§17 にない分類を実装が決めることになるため採らなかった。

### UCR-160-006 — INCORPORATED（v2.10.0）

- 対象: SPEC-160（§15、§19.2、§22、§22.2、§22.3、§22.4、§22.5、§59）
- 現在の仕様（改訂前）: `OBS-SEC-011` の3は、process起動時のSecurity Configuration validationの失敗だけを `security.fail_closed.triggered`（`STARTUP.SECURITY_CONFIGURATION`）で記録すると定めていた。UCR-160-001とUCR-160-004により、本eventはSecurity Controlの失敗だけに使う。API・Workerのprocessが、Security Configuration validationの成功の後、組み立ての途中（route registryの検査、rate limit storeのadapterやtoken verifierの初期化等）やAPIのHTTP listenで失敗して終了する場合に出すeventは、§22 になかった（§22.3 と §22.4 はprocessが動いている間の失敗であり、§49 はallowlistである）。起動時の本eventの出力形式も定めがなく、§15 は `environment` を必須とする一方、設定が不正なときは検証済みの値を得られなかった。§15 が必須とする `actor_type` も、§19 は列挙値を示すだけで、HTTP requestにもitemの処理にも属さないprocess単位のevent（§22.3、§22.4）にprocessごとの値を定めていなかった。
- 要求する変更（決定）: (1) §22 の表と §22.5 に新event `process.startup.failed` を定める（`OBS-REC-011`）。対象はSecurity Configuration validationの成功の後、HTTP request・jobの受付を始める前の失敗で、APIのHTTP listenの失敗を含む。`level=ERROR`、`result=FAILED`、`failure_class=null`、`operation_id`・`operation_execution_id`・`request_id` は `null`、`error_code` は起動の手順ごとに固定した `STARTUP_*` のsource-controlledな有限値（特定できない場合は `UNEXPECTED_INTERNAL_ERROR`）、`environment` は検証済みの値とする。例外のmessage・stack・causeを含めず、`security.fail_closed.triggered` を出さず、新しいmetric・alertは追加しない。(2) §22.2 に `OBS-SEC-014` を加え、起動時の `STARTUP.SECURITY_CONFIGURATION` の本eventを、API・Workerとも §15 の必須項目を全て持つ1件として、loggerを組み立てられない場合も出力する。`environment` は `APP_ENV` と `EXPECTED_OBSERVABILITY_ENV` がどちらも §15 の値で互いに一致する場合だけその値とし、それ以外は `null` とする（§15 の例外）。`OBS-SEC-011` の3に、Security Configuration validationの成功の後の起動の失敗は §22.5 で記録することを加える。(3) §19.2 を設け、process単位のevent（§22.3、§22.4、§22.5、`OBS-SEC-014`）の `actor_type` を、APIは `GUEST`、Email Workerは `SYSTEM_WORKER`、Reconciliation Workerは `SCHEDULED_RECONCILIATION` とし、`actor_ref` を `null` とする（`OBS-COR-012`）。§22.3 と §22.4 から §19.2 を参照する。(4) §59 に項目76を加える。
- 理由: 起動の失敗が記録されないと、exit codeとdeploymentの失敗だけが残り、設定の不正（運用者が直す）と実装の欠陥（コードを直す）をlogから区別できない（PR #139 のレビュー）。欠陥を `security.fail_closed.triggered` で記録すると、metric `r39x_security_fail_closed_total` と `OBS-ALT-014` をSecurity Controlでない失敗で増やす（UCR-160-004で解消した問題の再発）ため、別のeventが要る。API・Workerのbootstrapは最初に設定の検証を行い、その中の例外を全てSecurity Configurationの失敗とするため、それ以外の起動の失敗では検証済みの `environment` を使え、§15 の必須項目を満たせる。起動時のSecurity Configurationの記録は、改訂前の実装ではAPIが §15 の必須項目（`timestamp`、`environment`、`actor_type`、`schema_version`）を持たず、Workerは `APP_ENV` が不正な場合に何も出力していなかった。新しいeventが §15 の必須の `actor_type` を満たすには、processごとの値が要る。同じ欠けがあった §22.3 と §22.4 にも同じ値を使い、process単位のeventのActorを1か所で定める（PR #145 のレビュー）。
- 変更しない場合の影響: route registryの検査やadapterの初期化の失敗がlogに残らず、deploymentの失敗の原因を設定と欠陥のどちらか判断できない。記録を足す実装が `security.fail_closed.triggered` へ流れ、metricとalertを誤らせる。APIのlistenの失敗が、runtimeの既定の処理で構造化されないstack traceを出しうる。起動時のSecurity Configurationの記録が、APIでは §15 を満たさず、Workerでは `APP_ENV` の誤記のときに欠落する。
- 影響を受ける可能性がある仕様書: `SPEC-180`（§9、§15、§17、§40、§41。起動の手順、structured log、readiness、healthcheckを変えないため改訂しない）、`SPEC-140`（§85、`SEC-ERR-005`。Security Configuration validationの範囲と、失敗で起動を継続しないことを変えないため改訂しない）、`SPEC-170`（`TST-RLM-007` と `SPEC-110` §23.1 の許可表の検査の「startupで検出しReadyにならない」を変えない。実装PRでTest Caseを追加する）、`SPEC-200`（起動に関する受入条件は `ACC-DB-010`・`ACC-INF-006` だけで、記録を対象としないため改訂しない）。
- 反映: 本改訂（v2.10.0）で §15（`environment` の例外）、§19.2（`OBS-COR-012`）、§22（表）、§22.2（`OBS-SEC-011` の3、`OBS-SEC-014`）、§22.3 と §22.4（§19.2 の参照）、§22.5（`OBS-REC-011`）、§59 の76を変更・追加した。§19 の `actor_type` の列挙値と、Audit Eventの `actor_type` は変えない。新しい拒否条件、HTTP status、`SPEC-110` の応答のerror code、Domain State、API、Capability、§9.1 のinternal key、metric、alertは追加しない。追加するのは、event名 `process.startup.failed` と、logの `error_code` の値（`STARTUP_*`）だけである。新しいeventを足すこと、`error_code` を `READINESS_*`（§22.3）と同じくsource-controlledな手順ごとの値とすること、`failure_class` を常に `null` とすること、`operation_id` と `operation_execution_id` を持たせないこと、metric・alertを追加しないこと、起動時のSecurity Configurationの記録を `OBS-SEC-014` の形に揃えること、APIのHTTP listenの失敗を対象に含めることは、利用者の判断による（2026-12-06。`SPEC-000` §8）。§19.2 のprocessごとの `actor_type` と `actor_ref=null`、それを §22.3 と §22.4 にも適用することも、利用者の判断による（2026-12-07。`SPEC-000` §8）。
- 検討した別案: (1) `health.readiness.failed` に `STARTUP_*` を足して流用する。eventは増えないが、`OBS-SEC-013` の評価ごと・項目ごとの記録と意味が合わず、readinessの集計に起動の失敗が混ざるため採らなかった。記録しない案（改訂前の実装）は、設定と欠陥を区別できないため採らなかった。(2) `error_code` を §22.4 と同じく本文の表で列挙する案は、起動の手順が増えるたびに本書の改訂を要するため、常に `UNEXPECTED_INTERNAL_ERROR` とする案は、失敗した手順を区別できないため採らなかった。(3) `failure_class` を分類できる場合だけ設定する案は、分類の判断が実装に委ねられるため採らなかった。(4) §9.1 に起動用のinternal key（例: `STARTUP.PROCESS`）を足し `operation_execution_id` を生成する案は、起動をoperationとして扱うことになり §15 の分類の要件と衝突し、相関の相手のeventもないため、`STARTUP.SECURITY_CONFIGURATION` を流用する案は、§9.1 の用途の限定と設定・欠陥の区別に反するため採らなかった。(5) logを元にするalertを §47 に足す案は、§47 とalertの設定の改訂を要するため、本改訂では採らなかった。(6) `APP_ENV` が §15 の値ならその値を使い、そうでなければ出力しない案は、`APP_ENV` の誤記のときに記録が残らず、`EXPECTED_OBSERVABILITY_ENV` と食い違うときに誤ったlabelが付くため、APIの改訂前の形（§15 の必須項目を持たない固定のJSON）を例外として明記する案は、§15 の例外が広がりWorkerとの形の違いも残るため採らなかった。(7) APIのHTTP listenの失敗を対象外とする案は、構造化されないstack traceが残るため採らなかった。(8) process単位のeventの `actor_type` を、§22.5 と `OBS-SEC-014` だけに定める案は、§22.3 と §22.4 に同じ欠けが残り別のUCRを要するため、§15 に `actor_type=null` の例外を加える案は、§15 の例外が増えるため、§19 に新しい値（例: `SYSTEM_PROCESS`）を加える案は、Audit Eventの `actor_type` のCHECK（§33）とmigrationの改訂を要するため採らなかった。

### UCR-160-005 — INCORPORATED（v2.9.0）

- 対象: SPEC-160（§9.2、§59）、SPEC-200（`ACC-OBS-003`）
- 現在の仕様（改訂前）: §9.2 は `operation_execution_id` を「各server operation / worker item / reconciliation item開始時に生成」し、「retry attemptごとに新しいexecution ID」としていた。`SPEC-200` `ACC-OBS-003` は「retryごとに別executionを識別」としていた。どちらも、Clientの再送・replay、worker item・reconciliation itemの再実行、1つのoperationの中の `SPEC-150` `REL-DB-001` の自動transaction retry（`40001`、`40P01`、`55P03`）を区別していなかった。一方、§25.1 は `operation_execution_id` を「当該要求のoperationのもの」とし、`is_retry` をTransaction Aの内部retryの後のCOMMITでも `false` とする。`OBS-PAY-008` は `payment.order.purchase_started` と `http.request.completed` を `request_id` / `operation_execution_id` で結合し、§22.1 は3つのIDを「Caseを記録したoperationのもの」とする。これらは、1つのrequestのoperationにexecutionが1つだけあることを前提にしていた。
- 要求する変更（決定）: (1) §9.2 で、Clientの再送・replayとworker item・reconciliation itemの再実行は新しい実行として新しいexecution IDを持つと明記する。(2) 1つのHTTP requestのserver operationの中の `REL-DB-001` の自動transaction retryでは、全てのattemptで同じ `operation_execution_id` を使い、attemptは `attempt_number`（§15）で区別すると明記する。(3) worker item、reconciliation item、初期データの投入（`PROVISION.INITIAL_DATA_SEED`）の中の自動transaction retryは (2) に含めず、attemptごとに新しいexecution IDを持つと明記する。(4) `ACC-OBS-003` を同じ範囲に揃える。(5) 1つのoperationの中のそのほかの自動retry（Providerの呼出しなど）の扱いは変えない。必要になったら別のUCRで決める。
- 理由: プロジェクト所有者の明示的指示（2026-12-06、`SPEC-000 §8` の1）。Issue #127 で、DB層のlog eventに当該requestの `request_id`、`operation_id`、`operation_execution_id` を付けた。`transaction()` は `REL-DB-001` の自動retryを1つのoperationの中で行い、retry後の結果（`201` や `503`）は当該requestの1件の `http.request.completed` に出る。attemptごとにexecution IDを変えると、`http.request.completed`（と `payment.order.purchase_started`）が持てるのは1つのattemptのIDだけになり、前のattemptのDBのevent（`db.transaction.retry_scheduled` など。`503` の原因になった失敗を含む）を、当該requestの完了eventと同じexecution IDで追跡できない。`OBS-PAY-008` の2つのeventの結合は、両方が最後のattemptのIDを持てば成り立つが、§25.1 の「当該要求のoperationのもの」がどのattemptのIDかは本文から決まらない。attemptの区別は既存の `attempt_number` と `is_retry` で表せる。例外をHTTP requestのserver operationに限るのは、この結合の対象が当該requestの完了eventだからである。初期データの投入では、実行の `operation_execution_id` をKaraoke Slotの `generation_cause_key`（`SPEC-100 §13.5`）と、COMMITの結果が不明なときの再照合（`SPEC-100` `DB-SEED-002`）に使い、実装はattemptごとに新しいIDを生成している。その意味を変えないため、例外に含めない。
- 変更しない場合の影響: 本文が二通りに読め、attemptを通じて同じexecutionを使う実装が `ACC-OBS-003` に反すると判定されうる。反対の読みで実装すると、前のattemptのDBのeventを当該requestの完了eventと結合できず、`http.request.completed` にどのattemptのIDを出すかも決まらない。
- 影響を受ける可能性がある仕様書: `SPEC-200`（`ACC-OBS-003` を改訂する。v3.5.0）、`SPEC-150`（`REL-DB-001` と §11 は、retryの対象と方式を変えないため改訂しない）、`SPEC-100` / `SPEC-180`（初期データの投入の `SPEC-100` §13.5 の `generation_cause_key`、`DB-SEED-002`、`SPEC-180` `INF-SEED-004` は、attemptごとのexecution IDのまま変わらないため改訂しない）、`SPEC-170`（`ACC-OBS-003` と `OBS-COR-003` を参照するTest Caseはない。Test Caseは実装PRで追加する）
- 反映: 本改訂（v2.9.0）で §9.2 と §59 の75を変更・追加し、`SPEC-200`（v3.5.0）の `ACC-OBS-003` を改訂した。§15、§23、§25.1、`OBS-COR-003` は変更しない。新しい項目、event、Rule ID、metricは追加しない。
- 検討した別案: (1) attemptごとに新しいexecution IDを作り、`http.request.completed` には最後のattemptのIDを出す。前のattemptのDBのeventをresponseに結合できず、§25.1 の「当該要求のoperationのもの」とも合わないため採らなかった。(2) attempt用の別のID項目（例: `attempt_execution_id`）を足す。§49 のallowlistに項目が増えるが、`attempt_number` で足りるため採らなかった。(3) 初期データの投入、worker item、reconciliation itemの中の自動transaction retryも例外に含める。初期データの投入では `generation_cause_key` と再照合の基準の意味が変わり、実装とTestの追随も要る。結合の対象になる完了eventもないため採らなかった。

### UCR-160-004 — INCORPORATED（v2.8.0）

- 対象: SPEC-160（§9.1、§22、§22.2、§22.3、§22.4、§25、§59）
- 現在の仕様（改訂前）: v2.7.0（UCR-160-001）は `security.fail_closed.triggered` の `control_category` と `operation_id`（`OBS-SEC-011`）を定めたが、次の5点は本文から一意に決まらなかった。(1) Operation IDを持たない `SPEC-110` §23.1 の `/auth/*` へのrequestの `operation_id`（§9.1 の `HTTP.UNMATCHED_ROUTE` の括弧書きは未一致pathと未対応methodだけを挙げていた）。(2) 限定ビューにIdentityが存在しない `401 AUTHENTICATION_REQUIRED` の `control_category`（§22.2 の表は `AUTHENTICATION_REQUIRED` を `authentication` の行に置く一方、Identityの存在は `SPEC-110` §24.1 の手順3が判定する）。(3) `OBS-SEC-011` 第3項の「readinessのsecurity項目」の範囲と、security項目でないreadinessの失敗のevent。(4) Worker host / jobの実行時の失敗のevent。(5) StripeのCheckout Session / Refundの照会の失敗のevent。
- 要求する変更（決定）: (1) §9.1 と `OBS-SEC-011` 第2項で、`/auth/*` へのrequestを `HTTP.UNMATCHED_ROUTE` に含めると明記する。新しいinternal keyは追加しない。(2) §22.2 の `email_verification` の行に、限定ビューにIdentityが存在しない場合を加える。応答は `401 AUTHENTICATION_REQUIRED` のまま変えない。(3) §22.3 を追加し、`SPEC-180` §40 の項目をsecurity項目（`security_configuration`）、rate limit store（`rate_limit`）、DB到達不能（`db.availability.failed`）、その他（新event `health.readiness.failed`）に分け、評価ごと・項目ごとの出力と `READINESS_*` の `error_code` を定める（`OBS-SEC-013`）。(4) §22.4 を追加し、新event `worker.host.failed` と4つの `error_code`（`JOB_FAILED`、`TICK_FAILED`、`HEALTH_SERVER_FAILED`、`SHUTDOWN_FAILED`）を定め、停止のdeadlineの超過は `reliability.timeout.occurred` で記録する。`JOB_FAILED` は、jobの実行の開始時にWorker hostが生成し、jobのrun単位のeventと共有する `operation_execution_id`（§9.2）を持つ（`OBS-REC-010`）。(5) §25 に `OBS-PAY-010` を追加し、照会を作成と同じ `payment.checkout.provider_call` / `refund.provider_call` で呼出しごとに記録する。§22 の表に2つのeventを加え、§59に項目74を追加する。
- 理由: UCR-160-001 の実装（PR-A、PR #126）と後続の実装（PR-B: 起動時・readiness・Worker、PR-C: Stripe）で、値を仕様から決められなかった。logのschemaはallowlist（§49）なので、eventと値は仕様で定める必要がある。改訂前の実装（PR #122 を含む）は、security項目でないreadinessの失敗、Worker hostの失敗、Stripeの照会の失敗を `security.fail_closed.triggered` で記録しており、metric `r39x_security_fail_closed_total` をSecurity Controlでない失敗で増やしていた。
- 変更しない場合の影響: `/auth/*` の拒否とIdentity不在の `401` が実装ごとに異なる値になり、metricの `operation` / `control` labelで集計できない。security項目でないreadinessの失敗（DB timezone、migration等）、Worker hostの失敗、Stripeの照会の失敗は、記録するeventがないか、Security Controlの失敗として誤って記録される。
- 影響を受ける可能性がある仕様書: `SPEC-110`（§23.1、§24.1。応答と手順を変えないため改訂しない）、`SPEC-060`（§8.3。意味を変えないため改訂しない）、`SPEC-140`（§85、`SEC-DB-005`。Security Controlの定義を変えないため改訂しない）、`SPEC-180`（§17、§40、`INF-HLT-002`〜`INF-HLT-006`。readinessの項目と判定を変えないため改訂しない）、`SPEC-150`（Stripeの照会の `failure_class` の分類元。変えないため改訂しない）、`SPEC-170`（試験。実装PRでTest Caseを追加する）。
- 反映: 本改訂（v2.8.0）で §9.1、§22（表）、§22.2（`email_verification`・`rate_limit`・`security_configuration` の行、`OBS-SEC-011` 第2・3項）、§22.3（`OBS-SEC-013`）、§22.4（`OBS-REC-010`）、§25（`OBS-PAY-010`）、§59 の74を変更・追加した。新しい拒否条件、HTTP status、error code（`SPEC-110` の応答のerror code）、Domain State、API、Capability、metric、alertは追加しない。追加するのは、event名 `health.readiness.failed` と `worker.host.failed`、logの `error_code` の値（`READINESS_*` と §22.4 の4値）だけである。(1) を `HTTP.UNMATCHED_ROUTE` とすること（PR #126 のレビューで、`OBS-SEC-011` 第2項は `/auth/*` も含むと読む指摘があり、その読みを採った）、(2) を `email_verification` とすること（Identityの存在を判定するのは手順3であり、`OBS-SEC-010` の1は判定したcontrolの値を求める）、(3)〜(5) の分類とevent（rate limit storeのreadinessの失敗を `rate_limit` として本eventで記録すること、Stripeの照会を成功を含めて呼出しごとに記録することを含む）は、利用者の判断による（2026-12-02。`SPEC-000` §8）。`JOB_FAILED` の `operation_execution_id` を、jobの実行ごとにWorker hostが §9.2 に従って生成する値とすることも、利用者の判断による（PR #129 のレビューで、§15 が要求する `operation_execution_id` を含めないとしていた改訂案の矛盾が指摘された）。
- 検討した別案: (1) §9.1 に `/auth/*` 専用のinternal key（例: `HTTP.AUTH_TRANSPORT`）を追加する。認証中継への拒否をscan等と区別できるが、`OBS-SEC-011` 第2項の読みと合わないため採らなかった。(2) `authentication` とする。§22.2 の表の `AUTHENTICATION_REQUIRED` の位置には合うが、判定した手順と合わないため採らなかった。(3) rate limit storeのreadinessの失敗では本eventを出さず、`health.readiness.failed` とmetric `r39x_rate_limit_store_ready` だけで観測する。`SPEC-180` `INF-HLT-004` と `SPEC-140` §85 がstoreをSecurity Controlとして扱うため採らなかった。(4) 既存のeventに写せるものだけを写し、残りは記録しない。health serverと停止の失敗を観測できなくなるため採らなかった。また、`JOB_FAILED` について、`operation_id` も持たせない案（どのjobが失敗したかを特定できなくなる）と、§15 に `operation_execution_id` を省ける例外を設ける案（共通の契約に例外が増える）は採らなかった。(5) 照会の失敗のときだけ出力する。作成のeventと規則が分かれ、照会の回数と所要時間を観測できないため採らなかった。

### UCR-160-001 — INCORPORATED（v2.7.0）

- 対象: SPEC-160
- 現在の仕様（改訂前）: §22 は `security.fail_closed.triggered` に「control category」を要求し、§40 はmetric label `control` をbounded registryに限るとしていた。しかし値として定めていたのは §24.1 の `rate_limit` だけで、registryがなかった。Authentication / Authorizationの拒否、Origin / CSRF、Webhook signature、QR key、Security Configurationで出す本eventのcontrol categoryは未定義だった。
- 要求する変更: §22.2 にcontrol categoryの有限集合（`authentication`、`email_verification`、`business_profile`、`authorization`、`request_origin`、`rate_limit`、`webhook_signature`、`qr_key`、`security_configuration`）と、値の決め方（`OBS-SEC-010`）を定める。field名は `control_category` とし、metric `r39x_security_fail_closed_total` の `control` labelにも同じ値を使う。
- 理由: PR #109（`API-PUR-ELG-001`）のレビューで、Profile未解決の `409` を含むAuthentication / Authorizationの拒否のlogにcontrol categoryがないと指摘された。値が仕様にないため、実装は値を推測できなかった。§56.10 の調査（control categoryの特定）と、§40 のbounded labelを成立させるには、有限の値が必要である。
- 変更しない場合の影響: 実装ごとに異なる文字列がlogとmetric labelに入り、§40 のcardinality boundaryと §56.10 の調査要件を満たせない。Authentication / Authorizationの拒否は、metricでどの手順の拒否かを区別できない。
- 影響を受ける可能性がある仕様書: SPEC-140（Security Controlの定義元。意味を変えないため改訂しない）、SPEC-110（`API-PUR-ELG-001` の `409`。応答を変えないため改訂しない）、SPEC-170（試験。実装PRでTest Caseを追加する）
- 反映: 本改訂（v2.7.0）で §9.1（internal key `HTTP.UNMATCHED_ROUTE`、`STARTUP.SECURITY_CONFIGURATION`、`READINESS.SECURITY_CONFIGURATION`）、§22（field名）、§22.2（registry、`OBS-SEC-010`〜`OBS-SEC-012`）、§24.1（`rate_limit` の記述と、Client IPを導出できない `503` でも本eventを出力すること）、§40（`control` labelの参照先）、§56.10、§59 の73を変更・追加した。§22.1（UCR-160-002）とUCR-160-003（v2.6.0、§59 の72）の後に置くため、節番号を §22.2、§59 の項目を73、版を2.7.0とした。新しい拒否条件、HTTP status、error code、Domain State、API、Capabilityは追加しない。Authentication / Authorizationを手順ごとの4値に分けること、依存先の障害を評価を完了できなかった最初の手順に帰属させること、Webhook等を含む全Security Controlを対象にすること、Client IPを導出できない `503`（`SPEC-140` `SEC-API-031`）を `rate_limit` として本eventの対象にすること（改訂前の §24.1 は `ratelimit.decision.completed` だけを出力するとしていた）、Operation IDを持たない失敗のmetric `operation` labelに §9.1 のinternal keyを追加して使うこと（改訂前は §42 が `operation` labelを要求する一方、未一致のHTTP requestと起動時・readinessの失敗に使える値がなかった）、Webhookのsignature・timestampの拒否に §30.1 の集約を適用し、metricでは全件を数えること、request処理中にrate limitの構成が欠けている場合の `503`（`SPEC-140` `SEC-ABU-031`）を `rate_limit` として本eventの対象にすることは、利用者の判断による。

### UCR-160-003 — INCORPORATED（v2.6.0）

- 対象: SPEC-160（§25、§25.1、§56.1、§59）
- 現在の仕様（改訂前）: §21は、全てのserver operationの完了eventで `target_type` / `target_ref`、`business_cause_ref` などの調査の組を辿れることを求め、§56.1の1は、OrderのPublic Referenceから購入開始のOperationと要求を特定できることを求めていた。しかし、購入開始で要求とOrderを結び付けるeventと出力時点は定めていなかった。§25のcanonical eventsは、Checkout Attempt以降（`payment.checkout.attempt_created` など）だけを挙げていた。
- 要求する変更（決定）: §25のcanonical eventsに `payment.order.purchase_started` を追加し、§25.1で出力の条件と時点（`OBS-PAY-006`。Transaction Aの結果がOrderを示す新規作成・replay・既存Orderへの収束で、COMMITの確認後、後続のどの処理よりも前に要求ごとに1件）、項目と値（`OBS-PAY-007`。§15の共通項目と本event固有の項目。`purchase_cause_key` をsafeな既存UUIDとする根拠を含む）、operation終了eventとの関係・sampling・書込みの失敗の扱い（`OBS-PAY-008`）を定める。本eventに固有の項目 `purchase_start_outcome`（`CREATED|REPLAY|CONVERGED`）と、その判定の条件（`OBS-PAY-009`）を定める。§56.1の1に参照を加え、§59に項目72を追加する。
- 理由: Transaction AのCOMMITの後にCheckoutの開始が失敗する（`424 STRIPE_TEMPORARY_FAILURE` など）と、OrderはDBに残る。一方、`http.request.completed` はtargetを持たず、購入開始の要求とOrderを結び付ける記録がないため、§56.1の1に答えられない（PR #119 のレビューの指摘）。Checkout側のeventは、Checkout Attemptを作る前に終わる場合（DB障害、terminalのOrder、processの停止など）には出ず、targetも `CHECKOUT_ATTEMPT` なので、代わりにならない。logのschemaはallowlist（§49）なので、eventと値は仕様で定める必要がある。
- 変更しない場合の影響: Checkoutの開始に失敗した購入開始の要求を、Orderから特定できない。
- 影響を受ける可能性がある仕様書: `SPEC-110`（§28・§29の処理の順序と応答は変えないため改訂しない）、`SPEC-150`（retry・reconciliationを変えないため改訂しない）、`SPEC-170`（§55の共通項目の一覧は変わらない（固有の項目は本eventだけ）。`TST-OBS-001` の要求で足りるため改訂しない。Test Caseは実装PRで追加する）。
- 反映: 本改訂（v2.6.0）で §25（canonical events）、§25.1（本event固有の項目、`OBS-PAY-006`〜`OBS-PAY-009`）、§56.1の1、§59 項目72を変更・追加した。§15、§17、§20、§21、§49は変更しない（固有の項目は§22.1と同じく本eventだけのもので、§15の共通項目に加えない）。本event固有の項目のほかに、新しい項目・State・Operation・Capability・列・metric・alertは追加しない。`target_type` と `actor_type` は既存の値だけを使う。event名、Checkoutの開始の前に出力すること、新規作成・replay・既存Orderへの収束の3つで出力すること、`business_cause_ref` を `purchase_cause_key` とし、§10のsafeな既存UUIDとして根拠を書くこと、書込みの失敗で応答を変えないこと、新規作成・replay・既存Orderへの収束を本event固有の項目 `purchase_start_outcome` で区別すること（PR #121 のレビューの指摘。Order・Idempotency記録は要求ごとの区分と `request_id` を持たず、replayは元の記録を共有するため、事後にDBから区別できない）は、プロジェクト所有者の決定による（2026-11-30。`SPEC-000` §8）。`purchase_cause_key` の導出方法（`SPEC-100` §16は定めていない）は本UCRの範囲外とする。
- 検討した別案: (1) `http.request.completed` に `target_type=ORDER` と `target_ref` を載せる。新しいeventは要らないが、Orderの確定から記録までの窓が完了logまで広がるため採らなかった（本eventでも窓は狭まるだけで、なくならない）。(2) 本書を変えず、Checkoutの実装（PR-L1-3c）の `payment.checkout.attempt_created`・`payment.checkout.provider_call` で補う。これらはCheckout Attemptを作る前に終わる場合に出ず、targetが `CHECKOUT_ATTEMPT` でOrderとはDBを経由しないと結び付かないため採らなかった。(3) `business_cause_ref` を `null` にする。§21の組が欠けるため採らなかった。(4) 区別を `result` で表す（新規作成は `SUCCESS`、replayと収束は `NOOP`）。固有の項目は要らないが、replayと既存Orderへの収束を区別できないため採らなかった。(5) 区別できないという制限を明記するだけにする。実装はTransaction Aの結果で区分を正確に知っており、記録しない理由がないため採らなかった。

### UCR-160-002 — INCORPORATED（v2.5.0）

- 対象: SPEC-160（§19.1、§22、§59）
- 現在の仕様（改訂前）: §22は `consistency_review.lifecycle.changed` をopen/dedupe/resolve/recurrenceで出力し、key fieldsに `consistency_review_ref`、`error_code=reason_code`、lifecycle actionを挙げていた。lifecycle actionに当たる項目名・値、各場合のlevel・`result`・`failure_class`、出力時点、Business Profileを持たないPrincipalのactorは定めていなかった。`OBS-REC-004` はdedupeを既存Caseを指すeventとして出力することを求めるが、openとdedupeを区別する項目がなかった。`SPEC-150` `REL-AUTH-009` は「0件の観測をどう記録するかは `SPEC-160` が定める」としていた。
- 要求する変更（決定）: §22.1を追加し、event固有項目 `review_lifecycle_action`（`OPEN|RECURRENCE|DEDUPE|RESOLVE`）と判定条件（`OBS-REC-005`）、値ごとのlevel・result・failure_classと参照項目（`OBS-REC-006`）、記録の確定後だけの出力（`OBS-REC-007`。COMMITの成功、または `23505` の収束では再読込の後）、actorと含めない値（`OBS-REC-008`）、`REL-AUTH-009` のretryで `200` / `201` になった経路に専用のeventを出さないこと（`OBS-REC-009`）を定める。§19.1のauth-subject fingerprintの適用範囲に本eventを加える。§59に項目71を追加する。
- 理由: 実装は本eventでopenとdedupeを区別する必要があり（`OBS-REC-004`）、logのschemaはallowlist（§49、`SPEC-170` `TST-OBS-001`）なので、仕様にない項目は出力できない。値・levelを実装が決めると、本書のtaxonomyを実装が定めることになる。項目を§15に加えないのは、§24.1と同じく1つのeventだけの項目であり、`SPEC-170` §55の共通項目の一覧を変えないためである。
- 変更しない場合の影響: `API-AUTH-003` がCaseを起票しても本eventを出力できず（`OBS-REC-004` 未達）、Consistency Failureが `ERROR` のlogとして観測されない。他のreasonのCaseの起票でも同じ欠落が続く。
- 影響を受ける可能性がある仕様書: `SPEC-150`（`REL-AUTH-009` の委譲の文。意味が変わらないため改訂しない）、`SPEC-170`（§55の共通項目の一覧は変わらない。`TST-OBS-001` と既存のReview lifecycleのTest要求で足りるため改訂しない。Test Caseは実装PRで追加する）、`SPEC-100` / `SPEC-110`（列・API応答を変えないため改訂しない）。
- 反映: 本改訂（v2.5.0）で §19.1、§22（表の行、§22.1、`OBS-REC-005`〜`OBS-REC-009`）、§59 項目71を変更・追加した。§15、§17、§48、§56.9は変更しない。新しいState・Operation・Capability・列・metric・alertは追加しない。`operation_id`、`target_type`、`actor_type`、`error_code` は既存の値だけを使う。項目名・値、`DEDUPE` を `ERROR` とすること、Business Profileを持たないPrincipalの `actor_ref` をauth-subject fingerprintとすること、記録の確定後（COMMITの確認後、`23505` の収束では再読込の後）だけ出力すること、`REL-AUTH-009` のretryの経路に専用のeventを出さないことは、プロジェクト所有者の決定による（2026-11-29。`SPEC-000` §8）。

`UCR-180-007`（初期データの対象へGoods・Karaoke Sales Configuration・Exclusive Scope・Karaoke Slotを追加。`SPEC-180 §81`）に伴い、本改訂（v2.4.0）で §20（registryへ `KARAOKE_SALES_CONFIGURATION`・`KARAOKE_EXCLUSIVE_SCOPE` を追加）、§35、§37、`OBS-AUD-014`（Goods InventoryはGoodsのAudit Eventに含める、`EXISTING`・`DEFERRED` の対象はApplication Logだけ）を変更した。作成Operationは追加せず、`audit_event_type`・`actor_type`・`audit_result` は既存のallowlistの値だけを使う。`after_state` の `AVAILABLE` は `SPEC-090 §8.3` の既存のSlot Stateである。

`UCR-180-001`（初期データの投入）に伴い、本改訂（v2.3.0）で §9.1（internal key `PROVISION.INITIAL_DATA_SEED`）、§19.1（`INFRASTRUCTURE_OPERATOR` の許可範囲の変更）、§20（registryへ `ENTRY_TICKET_OFFERING` を追加）、§33.1（`operation_id` の記述）、§35、§37、`OBS-AUD-014` を変更・追加した。Event・Offeringの作成Operationは追加せず、`audit_event_type`・`actor_type`・`audit_result` は既存のallowlistの値だけを使う。

`UCR-140-003`（共有rate limit）に伴い、本改訂（v2.2.0）で §24.1（event `ratelimit.decision.completed`）、§40（allowed label `class_id`）、§42（`r39x_rate_limit_decisions_total` / `r39x_rate_limit_store_duration_seconds`）、§47（`OBS-ALT-041`、`OBS-ALT-042`。PR #41 第5回・第7回レビューで追加）と §42 の `r39x_rate_limit_store_ready`（`instance` label付き）を追加した。`SPEC-140` Part XIII と `SPEC-150` §58.1 の意味を観測する追加であり、rate limitのstate / API / Capabilityを追加・変更しない。

`UCR-140-003` の実装で見つかった次の2点を、同じ改訂（v2.2.0）で反映した。

- **UCR-RLM-IMPL-001:** `r39x_rate_limit_store_duration_seconds` のbucket境界が §41 に未定義だった。store deadline（250 ms、`SPEC-150` §9）以内に収まる境界として、§41 に `0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25` 秒を追加した。
- **UCR-RLM-IMPL-002:** §24.1 の `result` が共通 `result` enum と対応していなかった。`rejected` を `REJECTED`、`store_unavailable` を `FAILED` に対応させ、区別を `error_code` で行うと定めた。

`SPEC-110` §17（v2.6.0。`UCR-110-006`）が incoming `X-Request-Id` の採用を必須にしたため、本改訂（v2.2.1）で §8 の記述を揃えた。本書の §8 は従来からWeb / API logの相関を求めており、相関の要件は変えていない。

---

## 61. 最終確認

本仕様は次を意図的に行っていない。

- System Boundaryの変更
- Event Bus /別System of Recordの追加
- Browser / React SPAからBusiness Databaseへの直接業務更新
- `request_id` のIdempotency Authority化
- raw Idempotency Keyの通常log保存
- raw QR / Token / Credential / Secretの記録
- Email全文の通常観測dataへの保存
- Provider raw body / response全文の保存
- Domain State / Payment / QR / Notification lifecycleの再定義
- retry回数 / timeout / reconciliation cadence / Runbookの再定義
- `UNKNOWN_RESULT` の成功/失敗推測
- normal Conflict Loserのpaging化
- Metric labelへのhigh-cardinality identifier導入
- Audit EventのApplication Log sampling依存
- `recovery.exception.execute` のgeneric superuser化
- `UCR-130-005`（operational index）の反映済み仮定
