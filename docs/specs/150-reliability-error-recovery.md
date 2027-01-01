---
spec_id: SPEC-150
title: Reliability, Error and Recovery
version: 3.6.0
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
related_specs:
  - SPEC-040
  - SPEC-050
  - SPEC-160
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 150 Reliability / Error / Recovery

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるReliability Architecture、failure domain、error classification、timeout、retry、backoff、jitter、retry budget、idempotent retry、Database transaction retry、external provider result unknown、reconciliation、Consistency Review、stuck processing検出、scheduled recovery、manual recovery、Administrator recovery operation、graceful degradation、およびRecovery Runbookを定義する。

本書は **Reliability / Retry / Reconciliation / Recovery RunbookのCanonical Owner** である。

本書は上流Canonical Ownerが定義したDomain State、API endpoint、Database schema、Security Control、Payment lifecycle、QR format、Notification lifecycle、Role / Capabilityを変更しない。Reliability都合で上流の禁止遷移を追加許可したり、Provider Result Unknownを成功または失敗へ推測したり、Security Fail Closedを迂回してはならない。

本書はMVP、Step1、Step2等の実装段階でReliabilityを分断しない。長期運用される完成システムを対象とする。

---

## 2. 適用範囲

本書は以下へ適用する。

- React SPAからHono APIへの業務Request
- Neon Auth verification / recipient lookup
- Neon PostgreSQL connection / statement / transaction / lock
- Stripe Checkout / lookup / Webhook / Payment Confirmation / Refund
- Entry Ticket / Karaoke Ticket / QR token / Check-in
- Karaoke Slot / Hold / Reservation
- Goods Allocation / Inventory / Handoff
- Notification Request / Email Delivery Job / ZeptoMail / ZeptoMail Webhook
- Administrator / Staff mutationのresponse loss / retry
- scheduled reconciliation / consistency check
- Consistency Review Caseの作成・再評価・解消判定
- Security dependency failureとReliabilityの接続

以下は本書のCanonical Ownerではない。

- Domain State / Business Rule: `SPEC-030`
- Authentication / Authorization / Capability: `SPEC-060`
- Payment / Refund state machine: `SPEC-070`
- QR format / Check-in outcome: `SPEC-080`
- Karaoke時間・Hold・no-resale rule: `SPEC-090`
- Database table / column / constraint: `SPEC-100`
- HTTP endpoint / status / error envelope: `SPEC-110`
- Notification Domain / Processing State / ZeptoMail correlation contract: `SPEC-120`
- Admin / Staff Page / UX contract: `SPEC-130`
- Security Control / secret / replay tolerance / rate limit: `SPEC-140`
- log schema / audit event schema / metric / alert / retention: `SPEC-160`
- scheduler製品、deployment command、backup provider設定: `SPEC-180`

---

## 3. 依存仕様と採用理由

| Spec | 本書が直接利用するCanonical contract |
|---|---|
| `SPEC-000` | Canonical Owner、`depends_on`、Upstream Change Request、未決定事項決定規則 |
| `SPEC-010` | System Boundary、System of Record、`INV-010-01〜10` |
| `SPEC-020` | `FR-AUTH-*`、Payment / Ticket / Karaoke / Goods / Email / Admin / Staff / Cross-functional要件 |
| `SPEC-030` | Domain State、Business Rule、Domain Invariant、Consistency Review Case意味 |
| `SPEC-060` | Auth / Session / Role / Capability、Fail Closed、last Administrator protection |
| `SPEC-070` | Checkout / Payment / Webhook / Refund / Provider Result Unknown / Business Cause |
| `SPEC-080` | QR / Check-in / single-use / Token rotation / Consistency Failure |
| `SPEC-090` | 45分Hold、30分Payment Deadline接続、5分Safety Buffer、no resale、Check-in window |
| `SPEC-100` | Physical state、constraint、`READ COMMITTED`、lock、`40001` / `40P01` / `55P03`、Review table |
| `SPEC-110` | API error contract、idempotency、Webhook / Admin operation boundary |
| `SPEC-120` | Notification / Email Job / Attempt、ZeptoMail 10秒deadline、120秒claim、Unknown Resultの22時間照合期限、再送禁止 |
| `SPEC-130` | Recovery UI、Consistency Review UI、Admin/Staff Handoff semantics、recovery command wiring |
| `SPEC-140` | Security Fail Closed、Webhook replay tolerance（Stripe 300秒、ZeptoMail 過去24時間・未来300秒）、QR key protection、rate limit |

`SPEC-040` / `SPEC-050` は既存User Flow /一般画面のUX traceに使用する関連仕様であり、本書はそのPage / Routeを再定義しない。

### 3.1 `UCR-130-001〜006` / `UCR-150-001〜002` の扱い

`SPEC-130` の `UCR-130-001` / `002` / `003` / `004` / `006` および `UCR-150-001` / `UCR-150-002` が要求したCapability、Admin API、read contract、Recovery command、Recovery UI wiringはCanonical化済みである。本書のManual Recovery Runbookは、`SPEC-110 §48.5` のoperation-specific command（`API-ADM-REC-003〜007`）と既存canonical operation（`API-ADM-PAY-001` / `API-ADM-TQR-001` / `API-ADM-KRK-007` / `API-ADM-GDS-005` / `API-ADM-EML-004〜005`）をexactに使用する。route / schema / capability / state / lockは `SPEC-110` / `SPEC-120` / `SPEC-130` を参照し、本書では再定義しない。

`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` として残し、indexを先取りしない。

---

## 4. Canonical Reliability Terms

| Term | 意味 |
|---|---|
| Failure Domain | 他componentへ不整合を伝播させず隔離すべき障害単位 |
| Business Cause | 同一Domain effectを最大1回へ収束させる業務上の原因 |
| Transport Idempotency Key | HTTP mutation retryの相関key。Domain authorityではない |
| Provider Idempotency Key | Stripeの同一Provider side effectを再送時に相関するkey。ZeptoMailには無く、Email AttemptはProvider Correlation Key（`SPEC-120` §25）で相関する |
| Attempt | 同一Business Cause内で追跡される処理試行。上流がAttempt modelを持つ場合はその定義を使用する |
| Result Unknown | side effect開始可能性があるが、成功 / 失敗を安全に断定できないprocessing result |
| Reconciliation | Business DatabaseとProvider Authorityまたは関連Entityを再照合し、安全な既存結果へ収束させる処理 |
| Automatic Repair | 明示的Invariantとcurrent authorityだけから一意に決まる修復を人手なしで適用すること |
| Consistency Review | 自動修復すると二重side effectまたはBusiness Rule破壊の危険がある不整合を追跡する境界 |
| Stuck | 正常処理の期待時間を超えて非terminal processing stateに留まり、scheduled recovery対象となる状態 |
| Retry Budget | 同一Cause / dependencyに許可する自動retry回数・経過時間・layer数の上限 |
| Recovery Success | Authority、Business Database、Domain Invariantが再確認され、追加の推測処理なしで安定状態へ収束したこと |
| Recovery Failure | Retry budget / safe windowを使い切る、または安全な解消を一意に決められずReviewへ移行したこと |

---

## 5. Reliability Rule ID体系

| Prefix | Category |
|---|---|
| `REL-GEN-*` | Reliability general / failure classification |
| `REL-TMO-*` | Timeout / deadline |
| `REL-RTY-*` | Retry / backoff / jitter / retry budget |
| `REL-DB-*` | Database retry / transaction recovery |
| `REL-AUTH-*` | Neon Auth / Business Profile / Role reliability |
| `REL-PAY-*` | Stripe Checkout / Payment / confirmation |
| `REL-RFD-*` | Refund recovery |
| `REL-TQR-*` | Ticket / QR / Check-in |
| `REL-KRK-*` | Karaoke Slot / Hold / Reservation |
| `REL-GDS-*` | Goods / Inventory / Handoff |
| `REL-EML-*` | Notification / ZeptoMail / Email worker |
| `REL-WHK-*` | Stripe / ZeptoMail Webhook |
| `REL-REC-*` | Reconciliation / Consistency Review |
| `REL-ADM-*` | Administrator / manual recovery |
| `REL-SEC-*` | Security failure interaction |
| `REL-UX-*` | Reliability outcome →既存UI分類 |

同一Rule IDを別の意味へ再利用してはならない。

---

# Part I — Reliability Architecture

## 6. Reliability Objective

**REL-GEN-001:** Availabilityより、金銭、権利、Role、Inventory、Reservation、Check-in、WebhookのIntegrityを優先する。障害時に安全なAuthorityを確認できないmutationは停止する。

**REL-GEN-002:** 既にBusiness Databaseへ確定済みのOrder、Ticket、Reservation、Goods、Check-in、Refund、Notification historyをdependency failureだけで削除・巻き戻し・Owner変更しない。

**REL-GEN-003:** 外部Provider障害とBusiness Database障害を同一failure domainへまとめない。Provider failureはProvider-side processing recordへ、DB failureはDB transaction resultへ、Security failureはFail Closedへ分類する。

**REL-GEN-004:** recoveryは「元処理を最初から再実行」ではなく、current state、Business Cause、Provider correlation、DB unique / lockを再取得してから不足している安全な処理だけを行う。

**REL-GEN-005:** critical mutationはresponse loss後も同じBusiness Causeへ収束しなければならない。Client `request_id` はcorrelation用途のみでIdempotency Authorityにしない。

## 7. Failure Domain

Canonical failure domainは次とする。

1. Browser / network transport
2. Cloudflare Pages静的配信 / Browser内React SPA rendering（Web BFFは存在しない）
3. Hono API process
4. Neon Auth
5. Business Database / pool
6. Stripe API
7. Stripe Webhook delivery
8. ZeptoMail API
9. ZeptoMail Webhook delivery
10. Email worker / scheduled reconciliation worker
11. QR cryptographic key / Secret configuration
12. Administrator / Staff operational request

**REL-GEN-006:** あるfailure domainの失敗を、別domainの成功として偽装してはならない。例としてZeptoMail failureをOrder failureへ、DB outageをsold outへ、Auth outageをauthorization denialへ変換しない。

---

## 8. Failure Classification

Canonical processing result classは次の7種類とする。これはDomain Stateではない。

```text
SUCCESS
TEMPORARY_FAILURE
PERMANENT_FAILURE
UNKNOWN_RESULT
CONFLICT_LOSER
CONSISTENCY_FAILURE
SECURITY_FAILURE
```

| Class | 自動retry | Business Cause | Provider key | 新Attempt | Manual review | Client表示分類 |
|---|---|---|---|---|---|---|
| `SUCCESS` | No | 同じCauseへ収束 | 同じ成功結果 | No | No | completed / already completed |
| `TEMPORARY_FAILURE` | Budget内でYes | 原則同じ | Provider side effectが同一なら同じ | 明確に未受理と確定した場合のみ可 | budget exhausted時 | retry later |
| `PERMANENT_FAILURE` | No | 同じCauseを保持 | blind再送しない | 原因修復後に上流が許可する場合のみ | 条件付き | permanent failure |
| `UNKNOWN_RESULT` | Blind retry禁止 | 必ず同じ | 必ず同じ。safe window外は再送禁止 | No | 解消不能時Yes | result unknown / pending |
| `CONFLICT_LOSER` | Blind retry不要 | 競合元Causeを保持 | 通常Provider callなし | No | No | conflict / already completed |
| `CONSISTENCY_FAILURE` | 自動repairが一意な場合のみ | 既存Causeを保持 | 新key禁止 | No | 原則Yes | consistency review required |
| `SECURITY_FAILURE` | Security control自体が回復した後だけ再評価 | 元Causeを保持 | Security check前にProvider call禁止 | No | 設定破損時Yes | retry later / access denied |

**REL-GEN-007:** `REVIEW_REQUIRED`、`FAILED_RETRYABLE`、`UNKNOWN_RESULT` Job、HTTP `503`、DB `40001`は別layerの概念であり相互にState renameしてはならない。

**REL-GEN-008:** `UNKNOWN_RESULT`を「たぶん失敗」と扱って新しいBusiness Cause / Provider keyを発行してはならない。

---

# Part II — Timeout / Deadline

## 9. Canonical System-side Timeouts

外部ProviderのSLAを表す値ではなく、**本システムが1回の処理を占有し続けないためのdeadline**として以下を使用する。

| Operation | Deadline / timeout | Exhausted時 |
|---|---:|---|
| Neon Auth remote verification / user lookup | 3秒 / call | `TEMPORARY_FAILURE`; protected mutationはFail Closed |
| trusted JWKS refresh fetch | 3秒 | refresh 1回で打切り、Fail Closed |
| DB pool connection acquisition | 2秒 | `DATABASE_TEMPORARY_FAILURE` |
| normal DB statement | 5秒 | SQLSTATE `57014`。transaction rollback。`COMMIT` より前の文は `TEMPORARY_FAILURE`、`COMMIT` は `UNKNOWN_RESULT`。自動retryしない（`REL-DB-010`） |
| Admin / reconciliation read statement | 10秒 | item failure。全batchを無制限blockしない |
| DB lock wait (`lock_timeout`、各ロック取得ごと) | 1秒 / ロック取得 | SQLSTATE `55P03`。1 transaction attempt内で複数のロックを順に取得する場合、待機の合計は1秒を超えうる。lock conflictとして§11の`55P03`行のpolicyでtransactionを再試行する |
| normal Business DB transaction wall clock | 8秒 | rollback / unknown commit判定 |
| Stripe API request | 10秒 | side-effect callは`UNKNOWN_RESULT`、read-only lookupはtemporary failure |
| ZeptoMail Send Mail API request | **10秒** (`SPEC-120`維持) | `UNKNOWN_RESULT` |
| Email Job Claim Lease | **120秒** (`SPEC-120`維持) | abandoned claim recovery |
| generic reconciliation item processing | 15秒 | itemのみ延期 / Review判定 |
| Stripe / ZeptoMail webhook handler soft budget | 6秒 | retryable処理を早期終了させる |
| Stripe / ZeptoMail webhook handler hard deadline | 8秒 | response前に安全なreceipt更新を試行し、未完了は5xx |
| Admin manual recovery HTTP request | 15秒 | final result未確定ならpending / unknownを返し同期waitし続けない |
| Rate limit store operation（1 requestの評価1回） | 250ms | 失敗として扱い `503 TEMPORARY_UNAVAILABLE`。Fail Closed。再試行しない（`REL-SEC-003`） |

**REL-TMO-001:** Stripe Checkout Session lifetime / Payment Deadline 30分、Karaoke Hold 45分、Safety Buffer 5分、Email Unknown Resultの22時間照合期限、Webhook replay tolerance（Stripe 300秒、ZeptoMail 過去24時間・未来300秒。`SPEC-140` `SEC-PAY-006`・`SEC-EML-013`）は上流値をそのまま使用する。

**REL-TMO-002:** DB transactionをStripe / ZeptoMail / Neon Auth remote call中にopenしたままにしない。

**REL-TMO-003:** timeout発生後にcommit成否またはProvider resultが不明なら`UNKNOWN_RESULT`へ分類し、「timeout = failure」と断定しない。

---

# Part III — Retry / Backoff / Budget

## 10. Common Retry Rule

**REL-RTY-001:** retryは、同じinputを再送してもduplicate side effectが発生しないことをBusiness Cause、Provider idempotency、DB constraint、current stateのいずれかで証明できる場合だけ行う。

**REL-RTY-002:** exponential backoffのcanonical式は次とする。

```text
cap_n = min(max_delay, initial_delay * multiplier^(attempt_no - 1))
delay = random_uniform(0, cap_n)   # full jitter
```

`attempt_no` は初回retryを1とする。

**REL-RTY-003:** 固定backoffを使用するのは、safe read-only reconciliationまたは上流safe cutoffへ近づく長時間確認phaseだけとする。

## 11. Retry Policy Matrix

| Retry class | Initial | Multiplier | Max delay | Jitter | Max automatic attempts | Max elapsed | Exhausted |
|---|---:|---:|---:|---|---:|---:|---|
| DB `40001` | 50ms | 2 | 400ms | full | 4 transaction attempts total | 2s | 503 |
| DB `40P01` | 100ms | 2 | 800ms | full | 4 total | 3s | 503 |
| DB lock timeout `55P03` | 50ms | 2 | 400ms | full | 4 transaction attempts total | 5s | 503 |
| temporary DB connection acquisition | 100ms | 2 | 500ms | full | 3 connection attempts | 3s | 503 |
| Neon Auth temporary failure | 100ms | 2 | 500ms | full | 2 remote attempts | 7s | 503 / worker reschedule |
| Stripe Checkout creation, explicit temporary / same-key recovery | 500ms | 2 | 5s | full | initial + 4 same-key attempts | 30s | `UNKNOWN` / Review path |
| Stripe read-only lookup | 250ms | 2 | 2s | full | 4 attempts | 15s | scheduled reconciliation |
| Refund provider write, same-key | 1s | 2 | 5s | full | initial + 2 same-key attempts | 20s | stop provider writes; read-only reconcile |
| Stripe Checkout Session expire（`REL-PAY-016` の手順。適用は `SPEC-110` §30 だけ） | — | — | — | — | 1 call（自動retryなし。前後のread-only lookupも各1 call） | 1 callにつき10s（1回の処理で最大3 call） | read-only lookup 1回で判定し、確定しなければcallerの「結果不明」（`SPEC-110` §30 では `424`）。再試行はcallerの次の要求（同じ、または別のTransport `Idempotency-Key`）が手順を最初から行う |
| Stripe verified webhook internal processing | 5s | 2 | 5m | full | 6 internal attempts | 30m | Review |
| ZeptoMail rate limit clearly not accepted | 30s | 2 | 10m | full | 8 new Delivery Attempts | 45m | `BLOCKED` / Admin retry |
| ZeptoMail 5xx / timeout / connection reset | 30s | 2 | 30m | full, first phase | 8 reconciliation probes（再送しない） | 4h | long reconciliation phase |
| ZeptoMail Unknown long phase | 1h | fixed | 1h | ±10% | 18 reconciliation probes（再送しない） | 22h from first call | `BLOCKED` + Review |
| Notification recipient Auth lookup | 30s | 2 | 15m | full | 10 attempts | 2h | `BLOCKED` if still unavailable |
| abandoned Email claim before provider call | 30s | 2 | 5m | full | 3 recoveries / 15m | 15m | `BLOCKED` + Review |
| ZeptoMail webhook DB failure internal retry | 5s | 2 | 5m | full | 6 | 30m | Review |
| reconciliation item transient DB/provider read | 30s | 2 | 10m | full | 6 | 1h | manual/review |

**REL-RTY-004:** ZeptoMail `5xx` / timeoutは上流どおり`UNKNOWN_RESULT`であり、新Attempt / 新Provider Correlation Keyへ進まず、Send Mail APIを再度呼ばない。表の「reconciliation probe」は同じDelivery AttemptのProvider Correlation Keyで照合を1回行うことであり（`REL-EML-009`）、送信ではない。

**REL-RTY-005:** Refundが`UNKNOWN_RESULT`になった後、write retry budgetを使い切ったら同一Refundを再作成せず、Stripeのread-only authority lookupとWebhookだけで照合する。

## 12. Retry Budget / Storm Prevention

**REL-RTY-006:** 1つのlogical operationで自動retryを行うlayerは最大1層とする。Provider SDK内retryを無効化または0回にし、application retryと二重化しない。

**REL-RTY-007:** Browser mutationはHono側が`retryable=true`を返したことだけを根拠に連続自動再送しない。network loss時の自動再送は最大1回で、同じTransport `Idempotency-Key`を使用する。

**REL-RTY-008:** `429`はimmediate retryしない。`Retry-After`が信頼できるProvider responseとして存在する場合は、その値と本書backoffの**長い方**を使用する。ただしProviderの保証時間とは解釈しない。

**REL-RTY-009:** background retryは`next eligible time`を満たすrowだけをclaimし、同一rowをtight loopで再処理しない。

**REL-RTY-010:** dependency outage中は新しいside-effect retryより、既存Causeのread-only reconciliationを優先する。Security / DB / Auth failure中にProvider writeを先行させない。

---

## 13. Client Retry

**REL-RTY-011:** GET / status readはnetwork / 503に対し250ms、750msの2回までClient再試行してよい。

**REL-RTY-012:** mutation response loss時は次の順序とする。

1. 同じ`Idempotency-Key`を保持する。
2. owner/status readまたはAdmin detail readでcurrent stateを再取得する。
3. already completedなら既存結果を表示する。
4. current stateでmutation未成立が確認でき、APIがretryableなら同じkeyで最大1回再送する。
5. `UNKNOWN_RESULT` / reviewなら新しいCauseを作らず表示をpending / reviewへ切り替える。

**REL-RTY-013:** Check-inはTransport keyよりTicket consume-onceがauthorityであり、response loss後の再scanは既存Check-inへ収束する。

---

# Part IV — Database Reliability

## 14. Transaction Retry Boundary

`SPEC-100` の標準Isolation `READ COMMITTED` とlock orderingを維持する。

**REL-DB-001:** standard automatic transaction retry対象SQLSTATEは`40001`、`40P01`、`55P03`（lock timeout）のみとする。

**REL-DB-002:** `23505` / `23P01` / `23514` / `23503`をblind transaction retryしない。constraint名とcurrent stateを再読込し、known idempotent duplicate、known conflict loser、consistency failureのいずれかへ分類する。

**REL-DB-003:** retryするtransactionは同じBusiness Cause、同じnormalized input、同じauthorization principalの再評価結果を使用する。retryごとに新Order / new Hold / new Refund等を作らない。

**REL-DB-004:** transaction retry前に外部Provider callを再実行してはならない。外部callはtransaction外に分離する。

## 15. Commit Result Unknown

**REL-DB-005:** connection lossがCOMMIT送信前と確認できる場合はrollback相当として同じtransactionをbudget内で再試行してよい。

**REL-DB-006:** COMMIT送信後、acknowledgement受領前のconnection lossは`UNKNOWN_RESULT`とする。再試行前にBusiness Cause / unique relation / current stateを新connectionで照合する。

**REL-DB-007:** commit済みである可能性があるmutationに対し、新Business Causeを作らない。

**REL-DB-008:** current stateが既に期待結果ならexisting resultを返す。current stateが未変更と安全に確認できる場合だけ同じCauseでretryする。判定不能ならConsistency Reviewへ送る。

## 16. Pool / Query / Lock Failure

**REL-DB-009:** pool acquisition 2秒超過はDB unavailable扱いとし、empty list、not found、sold outへ変換しない。

**REL-DB-010:** statement timeoutは失敗したtransactionを明示的に`ROLLBACK`し、同じstatementを無制限にretryしない。REL-DB-001の対象SQLSTATE以外はquery plan / overload / dependency failureとして上位へ返す。

statement timeoutのSQLSTATE `57014`（`query_canceled`。statement timeoutとcancel requestを区別しない）は、REL-DB-001の対象に含めず、Honoは自動でtransactionをretryしない。明示的なtransactionで `COMMIT` より前の文が `57014` で失敗した場合は、§8 の `TEMPORARY_FAILURE` とする（「Budget内でYes」のbudgetは0回）。当該transactionは中止されcommitされないので、明示的に `ROLLBACK` し、同じtransactionを再利用しない。`COMMIT`、または書込みを含み暗黙のtransactionでcommitされる文が `57014` を返した場合は、PostgreSQLがcommitの完了後に保留中のcancelを処理して `57014` を返すことがあるため、REL-DB-006の `UNKNOWN_RESULT` とし、未commitと断定しない（`REL-TMO-003`）。API応答は `SPEC-110` §50 のとおり、Operationを完了できない場合は `503 DATABASE_TEMPORARY_FAILURE` とし、not found、sold out、empty list、conflict loserへ変換しない（Operationごとの部分障害の定めとWebhookの結果の表は `SPEC-110` §50 のとおり優先する）。Clientの再試行は、他の `DATABASE_TEMPORARY_FAILURE` と同じく §13 に従い、`57014` だけの規則を設けない。background処理の `57014` は §9 の各行（Admin / reconciliation readのitem failure等）と §11 のpolicyに従う。

**REL-DB-011:** lock timeout（SQLSTATE `55P03`）は一時競合とみなし、Business Causeを維持して§11の`55P03`行のpolicy内でretryする。`lock_timeout`の1秒は**各ロック取得の待機上限**であり、1 transaction attempt内のロック待ちの合計を1秒以下に制限するものではない（複数のロックを取得して待機した後にtimeoutすることがある）。retry budgetは、4 transaction attempts totalと、最初のattempt開始からのattemptおよびbackoffの累積に対する最大経過時間5秒で別に制限する。retryすると最大経過時間を超える見込みの場合はretryせず、budget枯渇として扱う。budget枯渇時は`503 DATABASE_TEMPORARY_FAILURE`とし、lock timeoutを「not found」「sold out」「conflict loser」へ変換しない。

`55P03`は待機中のSQL文をエラーで中断するが、明示的なtransactionを自動的にrollback完了させない。失敗したtransactionは失敗状態のまま残るため、retryの前に明示的に`ROLLBACK`し、同じBusiness Causeを用いて新しいtransactionで再実行する。

`FOR UPDATE SKIP LOCKED`（Email claim等）がskipするのは行ロックの競合だけである。`ROW SHARE`等のテーブルロックの待機は通常どおり`lock_timeout`の対象であり、DDLとの競合などで`55P03`が返る場合は、本policyのtransaction retry対象とする。

**REL-DB-012:** runtime failureとmigration failureを分離する。required schema / constraint / extensionが欠ける場合はruntime fallbackせずserviceをReadyにしない。

---

# Part V — Authentication Reliability

## 17. Neon Auth Verification

**REL-AUTH-001:** Auth verificationが3秒deadlineを超過、JWKS取得不能、issuer / keyを安全に確認不能な場合、protected operationは`SECURITY_FAILURE`またはtemporary auth failureとしてFail Closedにする。

**REL-AUTH-002:** JWKS refreshはtrusted configured endpointへ最大1回だけ行う。refresh失敗後にdecode-only JWT、expired token grace、cached successful roleで続行しない。JWKS refreshは、未知のkey id（`kid`）や署名検証の失敗を理由に、requestごとに起動しない。refreshはprocess単位で同時に1件（single-flight）とし、直近のrefresh開始から30秒の間は新たに開始しない。refreshが実行中または間隔内で、cacheのkeyでは検証できないtokenを受け取ったrequestは、refreshの完了を待たず `503 AUTH_SERVICE_TEMPORARY_FAILURE`（identityを安全に検証できない場合。`SPEC-110` §21）とする。これは「tokenの有効性を判定できなかった場合」であり、Authentication-failure guardに数えない（`SPEC-140` `SEC-ABU-020`）。cacheのkeyで検証できるtokenは、refreshの影響を受けない。これは、無効tokenの大量送信が認証基盤への通信を増やさないための上限である。30秒は運用判断値であり、より長い間隔への変更はSPEC-150の変更を必要とする。cacheしたtrusted keyには最大有効期間600秒（10分）を設ける。期限に達したkeyは、上記のsingle-flight・30秒間隔の範囲でJWKSから再検証し、JWKSに存在すれば有効期間を更新し、存在しなければ破棄する。再検証できない場合（取得不能、またはsingle-flight・間隔内で開始できない場合）は、期限切れのkeyを使わず、そのkeyで検証すべきtokenのrequestを `503 AUTH_SERVICE_TEMPORARY_FAILURE` とする（tokenの有効性を判定できなかった場合。guardに数えない）。これにより、署名鍵が失効・削除されても最大10分で反映される。経過時間（30秒の間隔、600秒の有効期間）は単調時計で測り、壁時計の補正（NTP等）の影響を受けない。

**REL-AUTH-003:** Session refresh failureはBrowser / React SPA側で再認証を要求し、Hono APIのprotected mutationを未検証Sessionで継続しない。

## 18. Business Profile Provisioning

**REL-AUTH-004:** parallel profile provisioningは`UNIQUE(auth_subject)` / `INSERT ON CONFLICT`のwinnerへ収束し、duplicate profileを作らない。

**REL-AUTH-005:** temporary DB failureはDB retry policyを使用する。Auth identityが存在するのにBusiness Profile relationが壊れている場合はProfileを推測再作成せずConsistency Reviewとする。

**REL-AUTH-009:** `API-AUTH-003` のProfile再select（`SPEC-100` `DB-AUTH-003`）が0件のとき、0件を観測したtransactionではProfileを作らず、同じtransactionでreason `AUTH_PROFILE_RELATION_INCONSISTENT`、対象 `auth_subject` のCaseを起票し（同じincidentは `REL-REC-016` により既存Caseへ収束する）、**commitしてから** `409 CONSISTENCY_REVIEW_REQUIRED` を返す。errorを返すことを理由にrollbackしない。Caseの `details` は `{}` とする（`REL-REC-008` のallowlistを広げない）。

- Caseの `UNIQUE(dedupe_key)` 競合は known idempotent duplicate（`REL-DB-002`）として既存Caseへ収束し、同じく409とする。競合した既存Caseが既にresolvedでも同様に409へ収束する。このrequestはresolve前の観測に基づく1回限りの結果であり、後続のrequestはcurrent stateで評価し直す（新しいState・APIは作らない）。`UNIQUE(dedupe_key)` の競合（`23505`）でtransactionがabortした経路にはcommitすべき変更が残らないため、rollbackで終わってよい（上記のcommit規則は、Caseの起票が成立した経路に適用する）。
- `40001` / `40P01` / `55P03` は `REL-DB-001` のpolicyで、transaction全体を同じCauseで再評価する。再評価でProfile rowが見えれば通常の200、rowがなくProfileのINSERTが成立すれば201になる。後者は0件を観測した後のretryの中で、retryの時点でrowがなく「未作成」と再評価された結果であり、不整合ではない。この経路ではCaseはcommitされない。0件の観測をどう記録するかは `SPEC-160` が定める（本書はlog schemaを固定しない。§63）。budgetを使い切った場合は `503 DATABASE_TEMPORARY_FAILURE`、COMMITの成否不明は `REL-DB-006` に従う。
- 後続のrequestで、Profile行がなく `INSERT ... ON CONFLICT` が行を挿入した場合は `SPEC-060` §16.2 の通常のprovisioning（201）であり、`REL-AUTH-005` の「推測再作成」に当たらない。unresolved Caseがあってもprovisionを止めない。再selectで0件を観測した場合は、そのrequestも本Ruleの対象とする。

## 19. Role Resolution / Revoke

**REL-AUTH-006:** Role resolution DB failure時はprivileged operationを503でFail Closedにする。Session内cached Roleをfallback authorityにしない。

**REL-AUTH-007:** Role revokeは次Requestからcurrent DB stateを使用する。retry中にRoleがrevokeされた場合、retry前にauthorizationを再評価し、revoke済みならmutationを続けない。

## 20. Initial Administrator Bootstrap / Emergency Recovery

初期Administrator bootstrapおよび「active Administratorが存在しない」緊急復旧は通常`role_assignment.manage` API外で行う。

**REL-AUTH-008:** bootstrap / emergency recoveryは、application Administratorが存在しないときだけ利用できるout-of-band recoveryとする。通常Admin UIのshortcutにしない。

Runbook:

- Trigger: active `ADMINISTRATOR` Role Assignment count = 0、または初回導入時
- Required authority: project-ownerにより承認されたinfrastructure / database privileged operator
- Preconditions: Neon Auth上の対象Auth Subjectが存在しEmail verified、Business Profileが一意に解決、既存active Administratorが0件
- Locks: `pg_advisory_xact_lock(hashtext('app:active-administrator-set'))`
- Allowed action: 対象Profileへ1件の`ADMINISTRATOR` active Role Assignmentを正規schema制約下で作成
- Forbidden: Client role claim更新だけで権限付与、既存Role history削除、複数bootstrap、constraint無効化
- Success: transaction commit後にactive Administrator count >= 1かつ次protected requestでcurrent Role resolution成功
- Unknown DB commit: new assignmentをblind insertせずactive assignmentを再読込
- Post verification: `role_assignment.manage`通常APIが利用可能、last-admin protectionが有効

実際のprivileged command / credential配置は`SPEC-180`が定義する。

---

# Part VI — Stripe Checkout / Payment Reliability

## 21. Checkout Session Creation Recovery

**REL-PAY-001:** Order / Allocation / HoldのDB commit前にStripe Sessionを作成しない。

**REL-PAY-002:** Stripe call前DB failureならProvider callを行わず、同じpurchase requestのDB transactionだけをretryする。

**REL-PAY-003:** Checkout create timeout / response loss / 5xxは同一Checkout Attempt、同一Order Snapshot、同一Stripe idempotency keyで回復する。

**REL-PAY-004:** `creation_result=UNKNOWN`中は別Attempt / 別keyを作らない。

**REL-PAY-013:** `provider_request_started_at` は、Stripeを呼ぶためにCheckout Attemptを作る、または再利用するtransaction（`SPEC-110` §29 手順4）で、DBの時刻（transactionの時刻）を記録し、最初のprovider callより前にcommitする。既に値があるAttemptでは上書きしない。このため `creation_result=PENDING` かつ `provider_request_started_at` が `NULL` のAttemptは、Providerを一度も呼んでいない。購入の継続は、そのAttemptに同じtransactionで起点を記録してから同じkeyで呼ぶ（新しいAttempt・新しいkeyを作らない）。購入が継続されないOrderは、§42 のOrder `PREPARED`（no-provider-call）として扱う。起点が記録済みで、起点から60秒以内（ちょうど60秒を含む）の `PENDING` は、provider callの途中として扱う。購入の継続はProviderを呼ばず、Attemptを変えない（同じOrderの要求はOrderのrow lockで直列化する。応答は `SPEC-110` §29 手順4）。scheduled reconciliationも扱わない（§21.2）。`provider_request_started_at` から60秒を過ぎても `creation_result=PENDING` のCheckout Attemptは、結果不明（`UNKNOWN_RESULT`）として扱う。購入の継続（`SPEC-110` §29 手順4）とscheduled reconciliation（§21.2）は、そのAttemptを同じtransactionで `UNKNOWN` に変えてから、§21.2 と `REL-PAY-004`・`REL-PAY-005` に従う。§21.1 の自動再試行と30秒の期限は元の処理だけのものであり、購入の継続は `UNKNOWN`（変えたものを含む）のAttemptについてProviderを呼ばない。60秒を過ぎた後のProvider操作はscheduled reconciliationだけが行う（§21.2）。新しいAttempt・新しいStripe idempotency keyを作らない。60秒は、同じkeyの再送の全体30秒（§21.1）、最後のcallのdeadline 10秒（§9）、結果を保存するtransactionまでの余裕の合計である。60秒は元の処理が停止したことを保証しないため、元の処理は §21.1 のとおり各callの直前に30秒の期限を確かめ、起点から30秒以降にcallを始めず、各callを起点から30秒までに打ち切る。回復で同じkeyのProviderを呼ぶのはscheduled reconciliationだけで、60秒を過ぎた後（または元の処理が結果を記録した後）なので、元の処理のcallとは時間で分かれる。直前の確認と送信の間でprocessが停止して、なお同じkeyのcallが重なっても、同じStripe idempotency keyで作られるSessionは高々1つである。同じkeyの処理中を示すProviderの応答（concurrent-idempotent `409`）は `UNKNOWN_RESULT` とし（`REL-EML-008` と同じ）、Attemptを `FAILED` にせず、新しいAttempt・keyを作らない。provider callの途中のprocessの停止や、結果を保存するtransactionの失敗で `PENDING` のまま残ったAttemptを、この規則で回復の対象にする（`UCR-150-007`）。

### 21.1 Automatic same-key schedule

Checkout Attemptが`UNKNOWN`なら、同じCheckout Attempt、同じOrder Snapshot、同じStripe idempotency keyで再試行する（`REL-PAY-003` / `REL-PAY-004`）。

本節の自動再試行と30秒の期限は、起点を記録してStripeを呼ぶ**元の処理**（`SPEC-110` §29 手順4〜7の同じ要求）の同期処理だけに適用する。購入の継続で `UNKNOWN`（`REL-PAY-013` で60秒を過ぎた `PENDING` を変えたものを含む）のAttemptを見た要求は、Providerを呼ばず、§21.2 に任せる（応答は `SPEC-110` §29 手順4）。§21.2 のProvider操作には本節の30秒の期限を適用しない。

- 再試行の間隔は §11 の「Stripe Checkout creation, explicit temporary / same-key recovery」行（初期500ms、倍率2、最大5s、full jitter）に従い、`REL-RTY-002` の式で決める。固定のeligible pointは使用しない（`REL-RTY-003`）。
- 初回callを含め最大5 provider invocationとする。
- 各callのdeadlineは、§9のStripe API request 10秒と、全体30秒の残りのうち短い方とする。
- 全体30秒の起点は `provider_request_started_at`（最初のprovider callより前に記録する。`REL-PAY-013`）とし、起点から30秒以降に新しいcallを始めない。全体30秒を超えて同期処理しない。
- 30秒の期限は、初回を含む各callの直前に確かめる。processは、起点を記録するtransaction（`SPEC-110` §29 手順4）を始める前に読んだ自processの単調時計の値を期限の基準にする。この値は起点より前なので、DBとprocessの時計のずれや、commitまでの遅延・processの停止があっても、callは起点から30秒より前に始まり、上記のdeadlineで起点から30秒までに打ち切られる。期限を過ぎていればcallを始めず、Attemptを変えない（`PENDING` のまま、`REL-PAY-013` の60秒を過ぎた後に回復の対象になる）。
- `429`は`REL-RTY-008`に従う（信頼できる`Retry-After`とbackoffの長い方）。その待機で起点から30秒に達する場合は新しいcallを始めない。

30秒時点で安全に確定しない場合、Orderは`PREPARED`を保持しscheduled reconciliationへ移す。

### 21.2 Scheduled reconciliation

`creation_result=UNKNOWN` と、`REL-PAY-013` の60秒を過ぎた `creation_result=PENDING` は1分ごとにscanし（`PENDING` は同じtransactionで `UNKNOWN` に変えてから扱う）、Stripe read-only lookup / same-key result recoveryを行う。初回Provider開始から30分で以下へ収束させる。`REL-PAY-015` の即時の判定不能は、30分を待たずに収束させる。

scheduled reconciliationは、元の処理（§21.1）の30秒の期限を過ぎた後のAttemptについて、Provider操作を行う唯一の経路である。起点から30分まで、1分ごとのscanで、Stripe read-only lookupと、同じAttempt・同じOrder Snapshot・同じStripe idempotency key・同じparams（同じ `expires_at`。`SPEC-070` `PAY-CHK-008`、§11）によるsame-key result recoveryを行ってよい。各callのdeadlineは §9 の10秒とし、§21.1 の30秒の期限は適用しない。起点の記録の後、最初のcallの前にprocessが停止したAttemptも同じ手順で扱う。得たSessionは、bindの前にread-only lookupで現在の状態を確かめ、`open` の結果は古くなっていないことも確かめたうえで（`REL-PAY-014`）、`SPEC-110` §29 手順8〜9 のtransaction Bの条件で判定し、満たさなければbindしない。

**same-key result recoveryへのparameterの拒否:** 起点から60秒を過ぎた後は、送る `expires_at` が作成時点から30分未満になるため（`SPEC-070` §11）、同じkey・同じparamsのsame-key result recoveryはStripeのminimum expiry制約でparameterの拒否（HTTP `400`、error type `invalid_request_error`）になりうる。Stripeの公開の契約は、検証で拒否された要求の結果を保存しないことは述べるが、以前の要求の保存済みの結果が検証より先に返ることは保証していない。以前の呼出しでSessionが作られていても再送が拒否される可能性があるため、この拒否を、そのkeyでSessionが作られていないことの確定に使わない。Attemptは `UNKNOWN` のまま（`FAILED` にしない）とし、`PAY-CHK-010` の新しいAttemptを許さない（同じOrderに支払可能なSessionを2つ作らない。`PAY-CHK-009`・`PAY-CHK-011`）。照合は起点から30分まで続け、保存済みのSessionが得られればtransaction Bの条件で判定する。30分で確定しなければ、下記の「判定不能」と `REL-PAY-005` に従う（Order `REVIEW_REQUIRED`、Consistency Review）。この拒否を非作成の確定として使うには、Stripeの権威ある契約または実機の検証で安全性を確かめたうえで、UCRで本節を改める。

- Session存在かつBinding可能（bindの前のlookupが `open` / `complete`。`open` は15秒以内の結果に限る。`REL-PAY-014`）: Binding永続化と上流preconditionを再評価し、許可される場合`AWAITING_PAYMENT`
- Session非作成 / 再利用不能がAuthorityから明確: `creation_result=FAILED`; Order / Allocation / Holdが有効なら`PAY-CHK-010`に従いnew Attemptを許可（基準は `REL-PAY-014`）
- 判定不能: Order `REVIEW_REQUIRED`可能なら遷移し、Consistency Review作成（分類・reason・Caseは `REL-PAY-015`）

**REL-PAY-005:** 30分超過後にUnknown Attemptをblind same-key writeで回し続けない。

**REL-PAY-014:** 上の「Session非作成 / 再利用不能がAuthorityから明確」は、同じAttempt・同じStripe idempotency key・同じparamsによるsame-key result recoveryがSessionを返し、そのSessionのread-only lookupが `status=expired` かつ `payment_status=unpaid` を返した場合だけとする（`SPEC-070` `PAY-CHK-007`。`expired` のSessionは `complete` にならない）。`UCR-150-009`。

- same-key result recoveryがSessionを返したら、まず `REL-PAY-015` の1〜3（応答の値とPayment Bindingで決まる）を判定する。当たらなければ、transaction Bの前に、そのSessionのread-only lookupで現在の `status` と `payment_status` を得る。same-key result recoveryの応答は保存済みの結果であり、Stripe側で `expires_at` より早く失効したSessionも `open` と返しうるため、応答だけでbindしない（失効したSessionをbindすると、`SPEC-110` §29 手順3が支払えないURLを返し続け、§42 のOrder `AWAITING_PAYMENT` の照合はPayment Deadline + 5分まで動かない）。lookupが `open` または `complete` を返した場合だけtransaction Bの条件で判定し、満たせばbindする（満たさなければ `REL-PAY-015` の4）。`open` はその後に変わりうる状態なので、lookupが `open` を返した場合のbindには、結果の鮮度の確認を加える。processはlookupを送る**前**に自processの単調時計を読み、transaction Bで `SPEC-110` §29 手順8のlockをすべて取得した後、Payment Bindingの保存より前に、その単調時計からの経過が §9 の「generic reconciliation item processing」の15秒以下であることを確かめる（`SPEC-110` §29 手順3・12と同じ単調時計の方式）。15秒を超えていれば（lookupの後にprocessが停止・遅延した場合など）、そのlookupの結果ではbindせず、`FAILED` にもせず、transaction Bで何も書かずにrollbackし、そのitemを延期する（§9 のExhausted時。次のscanでsame-key result recoveryとlookupからやり直し、起点から30分を超えれば `REL-PAY-005`・`REL-PAY-015` に従う）。`complete` と、`status=expired` かつ `payment_status=unpaid` は、その後に変わらない状態なので（`PAY-CHK-007`）、この確認をしない。lookupが `status=expired` かつ `payment_status=unpaid` を返した場合は、Orderの状態によらずbindせず、本規則で `FAILED` にする（Orderが `PREPARED` で資源が有効なら、`PAY-CHK-010` の新しいAttemptで購入を続けられる）。lookupが失敗した場合と、`expired` でも `unpaid` でない場合は、bindも `FAILED` もせず、起点から30分まで照合を続ける。鮮度の確認の後、commitまでの間に失効した場合（確認の後にprocessが停止した場合と、lookupから15秒以内に失効した場合）は、bindされたSessionとして §42 のOrder `AWAITING_PAYMENT` の照合が扱う（`SPEC-110` §29 手順12と同じ残余）。
- 本節の照合は、Sessionの非作成を確定する観測を定めない（Stripeは非作成を権威をもって示す手段を持たない）。上の段落の `400` は、引き続き非作成の確定に使わない。
- same-key result recoveryがSessionを返さない結果（結果不明、一時失敗、上の `400` を含む要求の拒否、認証の失敗）、lookupの失敗、および `status=expired` でも `payment_status=unpaid` でないSessionでは `FAILED` にしない。起点から30分まで照合を続け、30分で `REL-PAY-005`・`REL-PAY-015` に従う。
- `FAILED` への変更は、Order `FOR UPDATE` → Attempt `FOR UPDATE` の順（`SPEC-100` §48 のCheckout Bindingの行と同じ順序）でlockした後、Attemptが `UNKNOWN` のままである場合だけ行う。Attemptが既に `SUCCEEDED`・`FAILED` なら何も書かない（`REL-REC-010`）。Order・Allocation・Holdは変えない。新しいAttemptは `PAY-CHK-010` の条件でだけ作られる。
- 本規則は、そのAttemptに `REL-REC-020` のunresolvedのCaseがあるかによらず適用する（`REL-PAY-015` の即時の判定不能の4でCaseを記録した後に、lookupが `status=expired` かつ `payment_status=unpaid` を返した場合を含む）。その場合も、CaseとOrderは変えない（上のとおり）。`FAILED` の後のAttemptは §46 の対象ではない。Order `REVIEW_REQUIRED` は、§42 のOrder `REVIEW_REQUIRED` の照合が、Providerを呼ばずに、支払不成立の確定として `SPEC-030` の `REVIEW_REQUIRED -> PAYMENT_FAILED` へ進め、同じtransactionでAllocation / Holdを解放する（`REL-REC-001`・`REL-REC-003`・`REL-REC-018`。lock順は `SPEC-100` §48 の「Payment failure / cancel / expiry resource release」行、複合のOrderは「Combined payment failure / cancel / expiry」行）。この遷移は、Order `FOR UPDATE` の後に読んで、Orderが `REVIEW_REQUIRED` であり、そのOrderの `app.payment_bindings` の行が（`is_active` によらず）1行もなく、OrderのCheckout Attemptが1件以上あってすべて `creation_result=FAILED` である場合だけ行う。Attemptの `FAILED` は、Sessionの非作成 / 再利用不能がAuthorityから明確な場合だけ書かれ（§21.2。本節の照合では上の基準。`expired` のSessionは `complete` にならない）、新しいAttemptはOrderが `PREPARED` のときだけ作られ（`PAY-CHK-010`）、Payment Bindingの保存とAttemptの作成・`FAILED` への変更はいずれもOrderを先にlockする（`SPEC-100` §48）。このため、この条件ではこのOrderに支払が成立しうるSessionがなく、Payment Authorityを改めて得る必要がない。条件を満たさなければ本規則による遷移はしない。§47 `API-ADM-REC-004` は同じPayment Bindingを前提とするため、この経路の回復には使わない。Caseは、Orderが終端のStateへ収束した後にだけ、§55 のstale Caseとして `API-ADM-REC-007` でresolveする（post-verificationはProviderを呼ばず、`REL-REC-020` の `FAILED` の場合の条件で行う）。Orderが `REVIEW_REQUIRED` の間はresolveしない。

**REL-PAY-015:** 本節の「判定不能」は、次の即時の判定不能と30分の判定不能とし、reason（§43）を次のとおり使い分ける（`UCR-150-008`）。

- **即時の判定不能**（bindできない理由が時間の経過で解消しないもの。起点から30分を待たずに収束させる）: same-key result recoveryが返したSessionについて、次のいずれかに当たる場合。1〜3は、Orderの状態によらず4より先に判定し、1〜3のいずれかと4が同時に成り立つ場合は1〜3とする。
  1. transaction Bの条件（`SPEC-110` §29 手順9）のうち、金額、通貨、手順6で送った `expires_at` との一致、`created` + 30分が `expires_at` 以下であることのいずれかが成立しない: `PAY_BINDING_INCONSISTENT`
  2. Session IDが別のOrderのPayment Bindingにある（transaction Bの読取りで見つけた場合と、Payment Bindingの保存がSession IDの一意制約（`23505`）に当たった場合の両方）: `PAY_BINDING_INCONSISTENT`
  3. このAttemptのPayment BindingのSession IDが、返されたSessionと違う: `PAY_BINDING_INCONSISTENT`
  4. Orderが `PREPARED` でないこと、Payment DeadlineがDBの現在時刻以前であること、Allocation / Holdが有効でないこと、またはKaraokeの時間条件（`SPEC-110` §29 手順9）が成立しないことのためにbindできず、read-only lookupがSessionを `status=open` または `status=complete` と返した: `PAY_CHECKOUT_RESULT_UNRESOLVED`。lookupが `status=expired` かつ `payment_status=unpaid` を返した場合は `REL-PAY-014` に従い、lookupが失敗した場合は判定不能とせず照合を続ける。
- **30分の判定不能**: 起点から30分を超えても確定しない場合（`REL-PAY-005`）。Providerを呼ばず、`PAY_CHECKOUT_RESULT_UNRESOLVED` とする。即時の判定不能に当たらない結果（same-key result recoveryの結果不明・一時失敗・`400` を含む要求の拒否・認証の失敗、lookupの失敗）は、30分より前に判定不能としない。
- 判定不能のときは、Order `FOR UPDATE` → Attempt `FOR UPDATE` の順でlockした後、Attemptが `UNKNOWN` のままであることを確かめ（`UNKNOWN` でなければ何も書かない。`REL-REC-010`）、同じtransactionで次を行う。Attemptは `UNKNOWN` のまま残す（回復は §46）。ただし、そのAttemptに `REL-REC-020` のunresolvedのCaseが（reasonを問わず）既にあれば、新しいCaseを作らず、Orderも変えず、何も書かない（同じincidentで、即時の判定不能の後に30分の判定不能へ移ってもCaseを増やさない。`REL-REC-013`）。この経路は `dedupe_key` を計算せずCaseを記録しないので、Caseの記録・収束に当たらず、`SPEC-160` `consistency_review.lifecycle.changed`（`OBS-REC-004`・`OBS-REC-005` の `DEDUPE` を含む）を出さない。unresolvedのCaseがないと判定した並行の照合が `UNIQUE(dedupe_key)` に当たって既存Caseへ収束した場合は、`REL-REC-020` のとおり収束であり、`DEDUPE` とする。
  - Orderが `PREPARED` または `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にする（`SPEC-070` `PAY-REC-001`）。それ以外のStateのOrder（`REVIEW_REQUIRED` と終端のState）は変えない（`PAY-REC-002`）。
  - Caseを `REL-REC-020` の `dedupe_key` で記録する。
- 本節の1分ごとのscanは、`REL-REC-020` のunresolvedのCaseがあるAttemptのうち、起点から30分を過ぎたものだけを対象から除いてよい。この除外は負荷を抑えるためのものであり、判定の権威ではない。起点から30分を過ぎたAttemptは、照合してもProviderを呼ばず（`REL-PAY-005`）、unresolvedのCaseがあれば上のとおり何も書かないので、除外の有無で結果は変わらない。起点から30分以内のAttemptは、unresolvedのCaseがあっても対象から除かない。除くと、Sessionが `status=expired` かつ `payment_status=unpaid` になっても `REL-PAY-014` の `FAILED` へ収束せず、§46 の手動の回復もこの失効を `FAILED` の根拠にできず（`UCR-150-009` の範囲外の事項）、`REL-REC-020` のpost-verificationも `UNKNOWN` のAttemptのCaseをresolveしないため、CaseとOrderが収束しないからである。除かずに扱っても、上のとおりunresolvedのCaseがあれば判定不能でも新しいCaseを作らないので、Caseの件数は変わらない。

## 22. Active Checkout / Double Click / Reload

**REL-PAY-006:** existing Active Checkoutがある場合、double click / reload / retryは既存Bindingを返し、新Sessionを作らない。

**REL-PAY-007:** Customer success redirectはstatus readだけを行い、Payment Confirmationを開始するauthorityにしない。

**REL-PAY-008:** Payment Deadline経過後も、支払成功の可能性をStripe Authorityで否定できるまでAllocation / Holdを解放しない。Sessionの `expires_at` より前は、Sessionが失効済みであること、またはProviderの操作で支払可能性を終了させたことを確認できない限り、支払成功の可能性を否定できたことにならない（`SPEC-070` `PAY-CHK-007`・`PAY-FLR-003`、`UCR-070-001`）。

**REL-PAY-016:** bind済みのCheckout Session（有効なPayment BindingのSession ID）の支払可能性の終了（`SPEC-070` §27 の2・3、`SPEC-110` §30 手順3）は、1回の処理を次の手順で行う（`UCR-150-010`）。Providerの呼出しはすべてDB transactionの外で行い（`REL-TMO-002`）、各callのdeadlineは §9 のStripe API request 10秒とする。

1. そのSessionのread-only lookupを1回行い、次のとおり判定する。
   - `status=complete` かつ `payment_status=paid`: **成功Paymentあり**とする。失効を呼ばない。
   - `status=expired` かつ `payment_status=unpaid`: **終了を確認**したとする（`REL-PAY-014` と同じ基準。`expired` のSessionは `complete` にならない。`SPEC-070` `PAY-CHK-007`）。失効を呼ばない。
   - `status=open`: 2へ進む。
   - それ以外（lookupの失敗、応答の形の不一致、`complete` で `payment_status` が `paid` でない、`expired` で `payment_status` が `unpaid` でない）: **未確定**とする。失効を呼ばない。
2. StripeのCheckout Sessionの失効（expire）を1回呼ぶ。Stripe idempotency keyは、そのSessionのPayment BindingのCheckout Attemptの `public_ref`（小文字のUUID）から `checkout-expire:<public_ref>` として導出し、DBに保存しない。同じSessionの失効は、replayと別の要求を含め、常にこのkeyで呼ぶ（§8 の `UNKNOWN_RESULT` の「Provider key: 必ず同じ」、`REL-GEN-008`）。同じAttemptの同じStripe idempotency keyで作られるSessionは高々1つなので（`REL-PAY-003`・`REL-PAY-013`）、このkeyとSessionは1対1である。
   - 応答が同じSession IDのSessionを返し、`status=expired` かつ `payment_status=unpaid`: **終了を確認**したとする（1と同じ基準を失効の応答に当てる）。
   - それ以外（結果不明、一時失敗、要求の拒否（Sessionが `open` でないことによる拒否を含む）、認証の失敗、応答の形の不一致）: 拒否の理由（error code）で判定せず、3へ進む。Stripeは `open` でないSessionの失効を拒否するが、その拒否のerror codeを公開していないため、拒否を成功Payment・終了・失敗のいずれの根拠にもしない。
3. そのSessionのread-only lookupを1回行い、1と同じ基準で判定する。ただし `status=open` は**未確定**とし、失効を再び呼ばない。

- 本手順の失効とread-only lookupは自動retryしない（§11 の「Stripe Checkout Session expire（`REL-PAY-016` の手順）」行。本手順のlookupには §11 の「Stripe read-only lookup」行を適用しない）。1回の処理のProviderの呼出しは最大3回である。
- 結果は「成功Paymentあり」「終了を確認」「未確定」の3つとする。未確定は、callerにとっての「Providerの照会・失効の一時失敗、または結果不明」であり、Allocation / Holdを解放しない（`SPEC-070` `PAY-FLR-002`、`REL-PAY-008`）。再試行は、callerの次の要求（`SPEC-110` §30 では、同じTransport `Idempotency-Key` のreplay（`REL-RTY-007`）と、別のTransport `Idempotency-Key` の要求のどちらも）が本手順を1から行う。失効は `open` から `expired` への一方向の変化なので、本手順を繰り返しても重複した副作用は生じない（`REL-RTY-001`）。
- 失効の呼出しのfailure classは、timeout（§9）・応答の喪失・`5xx`・同じkeyの処理中を示すProviderの応答（concurrent-idempotent `409`。`REL-PAY-013`・`REL-EML-008` と同じ）を `UNKNOWN_RESULT`、`429` と送信前に失敗したことが明らかな接続の失敗を `TEMPORARY_FAILURE`、その他の `4xx`（`open` でないことによる拒否、認証の失敗を含む）を `PERMANENT_FAILURE` とする（記録は `SPEC-160` `OBS-PAY-010`）。この分類は呼出し1回の記録のためのものであり、§8 の表の自動retryやClient表示の分類を決めない。どの分類でも判定は3のlookupで行い、callerの応答は上の3つの結果から決まる。同じOrderへの並行の要求は同じkeyで失効を呼ぶので、Stripeが処理中の `409` を返しうるが、後の要求も3のlookupで判定する。
- Stripeは、endpointの実行が始まった後の最初の結果を（`500` を含めて）少なくとも24時間保存し、同じkeyの再送に返す。最初の失効の結果が保存されて終了を確認できない場合も、支払が成立しないままSessionが失効すれば、Sessionの `expires_at`（`SPEC-070` §11）の後は1のlookupが `status=expired` かつ `payment_status=unpaid` を返すため、本手順は失効を呼ばずに終了を確認できる。Sessionが `open` の間に支払が成立した場合は、`expires_at` の後も1のlookupが `status=complete` かつ `payment_status=paid` を返し、成功Paymentありとなる。
- `complete` で `payment_status` が `paid` でないSession（決済処理が続いている場合がある）は、成功Paymentとも終了とも扱わず、未確定とする。cardだけを扱う本システム（`SPEC-070` §8）では通常生じない。
- 本規則は `SPEC-110` §30 手順3（Entry・Goods・複合のOrderの `API-ORD-002`）に適用する。`SPEC-090` §12.5（時間条件を満たさないKaraokeのSessionの支払可能性の終了）と、照合（§42 等）が行う支払可能性の終了への適用は、その経路を実装する前に後続のUCRで定める。

## 23. Payment Confirmation Recovery

**REL-PAY-009:** verified Webhookまたはserver-to-server Stripe authorityがpaidを示しても、Order Purpose必須Domain effectを一括commitできない場合、Ticket / Reservation / Goods effectを部分的に作らない。

**REL-PAY-010:** `AWAITING_PAYMENT`でpaidが確認されBusiness Confirmation transactionが`40001` / `40P01` / `55P03`で失敗した場合、同じPayment Business CauseでDB retry policyを使用する。

**REL-PAY-011:** DB retry exhaustion、constraint inconsistency、resource reuseで安全なConfirmationができない場合、Orderを`REVIEW_REQUIRED`へ進められるなら進め、terminal OrderならConsistency Review Caseだけを作成する。

**REL-PAY-012:** late WebhookでPayment completionが期限内（`SPEC-070` `PAY-CHK-007`）と確認できても、Allocation / Holdが他取引へ再利用済みならEntitlementを奪い返さずReviewへ送る。

**REL-PAY-017:** Business Confirmation transaction（`SPEC-110` §32.1、`SPEC-100` §48 の各Confirmation行）は、`SPEC-100` §48 のlockをすべて取得した後、Order・Allocation・counter・権利・Payment Bindingを変える前に、次の前提を確かめる。1つでも成り立たなければ確定しない（`REL-PAY-009`、`REL-PAY-011`、`UCR-150-011`）。

| `condition` | 成り立たない前提 | 根拠 |
|---|---|---|
| `ORDER_PURPOSE_MISMATCH` | OrderのPurposeが、呼ばれたBusiness Confirmation transactionのPurposeと同じである | `SPEC-070` `PAY-ORD-004`、`SPEC-110` §32 手順15 |
| `ORDER_TOTAL_MISMATCH` | Order Itemの小計（`line_total_amount`）の合計がOrderのtotalと同じである | `SPEC-100` `DB-ORD-003` |
| `BINDING_AMOUNT_MISMATCH` | 確定の根拠のPayment Bindingの `amount_total`・`currency` がOrderのtotal・currencyと同じである | `SPEC-100` `DB-PAY-004`、`SPEC-070` `PAY-ORD-009` |
| `ALLOCATION_NOT_HELD` | Entry Ticket Order Itemごとに、そのItemの数量と同じ数量の `HELD` のEntry Sales Allocationが当該Orderにある（Allocationがない、`HELD` でない、数量が違う、のいずれもない） | `SPEC-070` §22 の1、`PAY-CFM-006` |
| `OFFERING_COUNTER_INSUFFICIENT` | 各Entry Ticket Offeringの `held_quantity` が、当該OrderのそのOfferingの `HELD` Allocationの数量の合計以上である | `PAY-CFM-006`、`SPEC-100` `DB-ENT-002`（`REL-REC-018` と同じ確認） |
| `PAYMENT_REFERENCE_CONFLICT` | 確定の根拠のPayment Bindingの `stripe_payment_intent_id`・`stripe_charge_id` が `NULL` か、呼出し側が渡した値と同じであり、別のPayment Bindingが同じ値を持たない | `SPEC-070` `PAY-CFM-015`、`SPEC-100` `DB-PAY-002` |

- 複数が成り立たない場合は、表の上の行を使う。
- 本規則の確認は、`SPEC-070` §19 の11（同じPaymentが別のOrderに使われていない）と12（Allocation / Hold / Domain precondition）と、4のうちOrderのPurpose（`ORDER_PURPOSE_MISMATCH`）を兼ねる（`SPEC-070` `PAY-WHK-017`）。確定を呼ぶ経路（`SPEC-110` §32 のWebhook、§42 の照合、`API-ADM-REC-004`）は、transactionの前にこれらを理由に止めず、本transactionへ進む。
- 表のAllocationとcounterの行はEntryの確定（`SPEC-070` §22）の前提である。Karaoke・Goods・複合の確定の前提（`PAY-CFM-008`〜`010`、`PAY-CFM-012`）の `condition` は、それぞれの確定の実装の前にUCRで本表へ加える。
- 確定しないときは、同じtransactionで次を行い、Allocation・counter・Ticket・Reservation・Goods Order Item・Notification Request・Payment Bindingを変えない（`PAY-CFM-004`）。
  - Orderが `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にする（`SPEC-070` `PAY-REC-001`）。既に `REVIEW_REQUIRED` なら変えない。
  - Caseを `REL-REC-021` の `dedupe_key` で記録する。
  - Webhook（`SPEC-110` `API-WHK-001`、§27 の内部retry、§42 の照合worker）から呼ばれた場合は、Receiptを `SPEC-110` §32 手順16 の条件付き更新で `REVIEW_REQUIRED` にする。0行なら、Order・Caseを含むtransaction全体をROLLBACKする（`REL-WHK-004`）。HTTP応答は `SPEC-110` §32.2 の `REVIEW_REQUIRED` の行とする（`REL-WHK-005`）。照合と `API-ADM-REC-004` はReceiptを持たない。
  - §42 の照合（上のWebhookの照合workerを除く）から呼ばれた場合は、OrderとCaseをcommitしたitemを完了として扱い、他のitemを続ける（`REL-REC-002`）。その後のOrder `REVIEW_REQUIRED` は §42 の「Order `REVIEW_REQUIRED`」の行が扱う。
  - `SPEC-110` `API-ADM-REC-004` から呼ばれた場合は、OrderとCaseを同じtransactionでcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED`（`details: null`。`SPEC-110` §49）を返す。errorを返すことを理由にrollbackしない（`REL-REC-018` と同じ）。Transport Idempotencyの記録（`SPEC-110` §18.1）は、成功の場合と同じく、`SPEC-100` `DB-IDM-002` の位置（業務rowのlockより前）で同じtransactionにINSERTし、OrderとCaseと同じcommitで確定する（`SPEC-110` `API-IDM-004`。結果の参照はOrderの `public_ref`）。同じkeyの再送はreplay（`API-IDM-006` の2）として現在の状態で評価し直され、前提がなお成り立たなければ同じCaseへ収束して同じ `409`、成り立てば確定する。
- lockの後に読んだ確定の根拠のPayment Bindingが非active（`is_active` が `false`）なら、OrderのStateによらず（`CONFIRMED` でも `PAY-CFM-005` の再試行として扱わず）、確定へ進まず、Order・資源・権利・Payment Bindingを変えず、本規則のCaseを作らない。Webhookから呼ばれた場合の扱いは `REL-PAY-018` の3による（`UCR-150-012`）。§42 の照合と `API-ADM-REC-004` から呼ばれた場合の応答は本規則と `REL-PAY-018` の対象外とする（`UCR-150-012` の範囲外の事項 (2)）。
- lockの後に読んだOrderが `CONFIRMED` なら `PAY-CFM-005` に、終端のStateなら `PAY-WHK-013` に従い、本規則の確認に入らない。`PREPARED` なら確定へ進まず、Order・資源・権利・Payment Bindingを変えず、本規則のCaseを作らない。Webhookから呼ばれた場合に、終端・`PREPARED` のOrderについて記録するCaseとReceiptの結果・HTTP応答は `REL-PAY-018` による（`UCR-150-012`）。§42 の照合と `API-ADM-REC-004` から呼ばれた場合の終端・`PREPARED` のCaseと応答は本規則と `REL-PAY-018` の対象外とする（`UCR-150-012` の範囲外の事項 (2)）。
- 確認の後に、Payment Bindingの `stripe_payment_intent_id`・`stripe_charge_id` の更新が一意制約（`23505`）に当たった場合（読取りと更新の間に別のBindingが同じ値を得た場合だけで、通常は生じない）は、`REL-DB-002` のconsistency failureとしてtransaction全体をrollbackし、Caseを作らない。Webhookでは `REL-WHK-004` に従いReceiptを `FAILED_RETRYABLE` に保存し（`SPEC-110` §32.2 の `FAILED_RETRYABLE` の行）、§42 の照合はそのitemを失敗として扱い、`API-ADM-REC-004` は `500 INTERNAL_ERROR` とする。rollbackするのは確定のtransaction全体（Order・Allocation・counter・権利・Payment Binding・Case・Transport Idempotencyの記録と、同じtransactionで書いたAudit）である。`SPEC-160` §37 `OBS-AUD-012` のimportant failureのAuditは、rollbackしたtransactionには残らないため、既存の規則（`SPEC-160` §37。操作者と対象を安全に特定できる場合）に従って記録する。再処理では、本規則の確認が先に重複を見つけて `PAYMENT_REFERENCE_CONFLICT` になる。
- 本規則の前提は、いずれも通常の操作では崩れない（購入開始・Checkoutのbind・解放がlockの下で保つ）。成り立たないのは欠陥か、out-of-bandな変更の後である。自動修復はしない（`REL-REC-003`）。

**REL-PAY-018:** `checkout.session.completed` のWebhook（`SPEC-110` `API-WHK-001`、§27 の内部retry、§42 の照合worker）で、Payment Bindingへ解決できた（`REL-WHK-010` に当たらない）Eventは、次の順に判定し、確定へ進まない場合を次のとおりとする（`SPEC-070` §19・`PAY-WHK-013`・`PAY-WHK-015`、`UCR-150-012`）。

1. Stripeからserver-to-serverで取り直したCheckout Session（`SPEC-110` §32 手順13）が `status=complete` かつ `payment_status=paid` でない場合は、確定へ進まず、Order・Case・Payment Bindingを変えず、Receiptを `FAILED_RETRYABLE` にする（`REL-WHK-004`。`REL-PAY-016` の未確定と同じ基準）。取り直しの失敗も同じとする。`API-WHK-001` のrequestでは、1・2の判定に使う値（取り直したSessionと、lockなしで読んだPayment Binding・Order・Checkout Attemptの値）がすべてそろい、判定を始める時点で、soft budget（§9）を過ぎていないことを確かめる。過ぎていれば、取り直しの結果をいつ得たかによらず、1・2を判定せず、業務のtransactionを始めずに、同じとする（再送された同じEventの処理が取り直しからやり直す）。この確認、1・2の判定、`SPEC-160` §30.2 の金額・通貨の値の保持は、途中でDB・Provider等の非同期の処理を待たずに続けて行う（hard deadlineの応答が間に入らない）。
2. 次の表の `condition`（経路が `completed` の行）のいずれかが成り立つ場合は、確定のtransaction（`SPEC-110` §32.1）を呼ばず、下記のReview記録のtransactionで記録する。表の確認は、取り直したSessionと、lockなしで読んだPayment Binding・Order・Checkout Attemptの値で、transactionの前に、PaymentIntent・Chargeの確認（`SPEC-070` `PAY-CFM-015` の一時失敗）より先に行い、表の `condition` とその一時失敗が同時に成り立つ場合も表に従う（`PAY-CFM-015` の例外。表の判定は取り直したSessionとDBの値だけで決まり、確定しないため成功Paymentを確かめる必要がない）。複数が成り立つ場合は表の上の行を使う。
3. 2に当たらなければ、`PAY-CFM-015` の確認の後に確定のtransactionを呼ぶ。2の確認の後にPayment Bindingが非activeになっていて確定のtransactionが何も変えずに戻った場合は（OrderのStateによらず、次の文より先に判定する）、Receiptを `FAILED_RETRYABLE` にする（同じEventの再処理が2の表の `BINDING_NOT_ACTIVE` に当たる）。そうでなく、確定のtransactionがlockの後にOrder `PREPARED` または終端のStateを読み、何も変えずに戻った場合（`REL-PAY-017`）は、同じEventの処理でReview記録のtransactionを行う。

| `condition` | 経路 | 成り立つ場合 | 根拠 |
|---|---|---|---|
| `BINDING_NOT_ACTIVE` | `completed` | Session IDのPayment Bindingの `is_active` が `false` | `SPEC-100` §21、`SPEC-070` §10 |
| `SESSION_MODE_MISMATCH` | `completed` | Sessionの `mode` が `payment` でない | `SPEC-070` §8、§19 の5 |
| `SESSION_AMOUNT_MISMATCH` | `completed` | Sessionの `amount_total` がOrderのtotalと違う | §19 の8、`PAY-ORD-009` |
| `SESSION_CURRENCY_MISMATCH` | `completed` | Sessionの通貨がOrderの `currency` と同じ通貨でない（比べ方は `SPEC-110` §29 手順9 と同じ） | §19 の9、`PAY-ORD-009` |
| `SESSION_CORRELATION_MISMATCH` | `completed` | Sessionの `client_reference_id`・`metadata.order_ref` がOrderの `public_ref` と、`metadata.checkout_attempt_ref` がPayment BindingのCheckout Attemptの `public_ref` と一致しない（値がない場合を含む） | §19 の10、§10 の3・6 |
| `EXPIRED_EVENT_SESSION_PAID` | `expired`（`REL-PAY-019`） | 失効のEventのSessionを取り直すと `status=complete` かつ `payment_status=paid` | `SPEC-070` §20、`PAY-CHK-007` |
| `ORDER_PREPARED` | 両方 | Review記録のtransactionのlockの後に読んだOrderが `PREPARED` | `SPEC-070` §20 |

- **Review記録のtransaction:** Session IDのPayment Bindingを読み、そのOrderを `FOR UPDATE` でlockし、同じlockの下でPayment Bindingを読み直す（Payment BindingはOrderのrow lockの下でだけ変わるため、Orderを先にlockする。`SPEC-100` `DB-PAY-008`。Allocation / Hold・counter・権利はlockしない）。読み直したPayment BindingがlockしたOrderのものであることを確かめ、その `payment_binding_id` をCaseの対象FKとする。読み直したPayment Bindingが非activeなら、`completed` では `condition` を `BINDING_NOT_ACTIVE` とし（下のOrderのStateの扱いは同じ）、`expired` では何も記録せずReceiptを `IGNORED` にする（`REL-PAY-019`）。lockの後に読んだOrderのStateで次のとおり記録し、Case・Order・Receiptを同じtransactionでcommitする。
  - `condition` は、2で成り立った表の行、なければlockの後のOrderが `PREPARED` なら `ORDER_PREPARED` とする。どちらもなく、lockの後のOrderが `PAYMENT_FAILED`・`CANCELED`・`EXPIRED` なら、`REL-REC-022` のCaseとする。いずれにも当たらない場合（2の確認とlockの間にStateが変わった場合）は何も記録せず、Receiptを `FAILED_RETRYABLE` にする（同じEventの再処理が1からやり直す）。以上は `checkout.session.completed` の場合である。`checkout.session.expired`（`REL-PAY-019`）では、`condition` は、lockの後のOrderが `PREPARED` なら `ORDER_PREPARED`、lockの後も `AWAITING_PAYMENT` でlookupが `status=complete` かつ `payment_status=paid` なら `EXPIRED_EVENT_SESSION_PAID` とし、lookupが `status=complete` かつ `payment_status=paid` でlockの後のOrderが終端のStateなら、`completed` と同じく `REL-REC-022` のCaseとする（`SPEC-070` `PAY-WHK-013`。lookupで支払の成功を確かめている）。いずれにも当たらなければ何も記録せず、`REL-PAY-019` のそのStateの行に従う（`REVIEW_REQUIRED`・`CONFIRMED`・終端は `IGNORED`。lookupで支払の成功を確かめていない終端には `REL-REC-022` のCaseを作らない）。
  - Orderは、`AWAITING_PAYMENT` と `PREPARED` なら `REVIEW_REQUIRED` にする（`SPEC-070` `PAY-REC-001`）。`REVIEW_REQUIRED`・`CONFIRMED`・`PAYMENT_FAILED`・`CANCELED`・`EXPIRED` は変えない（`PAY-REC-002`、`PAY-WHK-012`）。
  - `condition` のあるCaseはreason `PAY_CONFIRMATION_INCONSISTENT` とし、`REL-REC-021` の `dedupe_key`・対象FK・`details` で記録する。`REL-REC-021` のとおりCaseのINSERTは一意制約の競合でtransactionを中止しない形で行い、Receiptの記録を続ける。
  - Receiptは `SPEC-110` §32 手順16 の条件付き更新で `REVIEW_REQUIRED` にし、HTTP応答は §32.2 の `REVIEW_REQUIRED` の行（200）とする（`REL-WHK-005`）。0行なら、Order・Caseを含むtransaction全体をROLLBACKする（`REL-WHK-004`）。
  - Allocation・counter・権利・Notification Request・Payment Binding（`SPEC-100` `DB-PAY-008` の4列と `is_active` を含む）は変えない。終端のOrderでも、成功PaymentとのcorrelationをPayment Bindingに記録しない（`DB-PAY-008` は確定と同じtransactionでだけ書く）。
- 本規則で `REVIEW_REQUIRED` にしたReceiptの同じEventの再受信は、業務処理をしない（`SPEC-110` §32 手順8）。同じOrderの別のEvent（同じSessionを指す別のEventなど）は、同じkeyの既存Caseへ収束する。
- 観測: 金額・通貨の不一致は `SPEC-160` `OBS-PAY-003` の `CONSISTENCY_FAILURE` のlog（期待値と観測値はlogにだけ出し、`details` に入れない）、`SESSION_CORRELATION_MISMATCH`（Review記録のtransactionがlockの後に選んだ最終の `condition` がこの値の場合だけ）は `SPEC-160` §30 の `webhook.stripe.correlation_failed`、Caseの記録は `consistency_review.lifecycle.changed`（`OBS-REC-004`〜`007`）とする。新しいeventは加えない。`webhook.stripe.*` の項目と値は `SPEC-160` §30.2 に従う（`UCR-160-009`）。
- 本規則の分岐は、いずれも通常の操作では生じない。自システムはSessionに `mode`・金額・通貨・correlationの値を設定し（`SPEC-070` §8・§10）、Payment BindingをOrder `AWAITING_PAYMENT` と同じtransactionで保存し（`SPEC-110` §29 手順8〜11）、`is_active` を `false` にする経路を持たず、Orderを未支払側の終端へ進めるのはStripeで支払が成立しないことを確かめた後である（`SPEC-070` `PAY-FLR-003`・`PAY-FLR-007`・§27、`REL-PAY-014`・`REL-PAY-016`）。生じるのは欠陥、out-of-bandな変更、Stripeの契約からの逸脱であり、自動修復しない（`REL-REC-003`）。

**REL-PAY-019:** `checkout.session.expired` のWebhook（`SPEC-110` `API-WHK-001`、§27 の内部retry、§42 の照合worker）で、Payment Bindingへ解決できたEvent（`REL-WHK-010` に当たらない）は、次のとおり扱う（`SPEC-070` §20、`UCR-150-012`）。Orderの扱いは、Orderのrow lockの後に読んだStateで決め、Payment Bindingの `is_active` もそのlockの下で読み直した値で判定する（解放のtransactionで非activeを読めば、何も変えずReceiptを `IGNORED` にする）。本規則はTicket / Reservation / Goods fulfillmentを作らない（`SPEC-070` `PAY-WHK-016`）。

- Payment Bindingの `is_active` が `false`: Orderを変えず、Receiptを `IGNORED`（200）にする。
- `AWAITING_PAYMENT`: lockなしで読んだStateが `AWAITING_PAYMENT` の場合に、transactionの前に当該Sessionのread-only lookupを1回行い、lockの後のStateも `AWAITING_PAYMENT` のときに次のとおりとする。
  - `status=expired` かつ `payment_status=unpaid`: `SPEC-070` `PAY-FLR-003`・`PAY-FLR-004` のとおり、同じtransactionでOrderを `EXPIRED` にして解放し、Receiptを `PROCESSED` にする。解放でcounterが不足する場合（`REL-REC-018`）は、同条のとおりOrder・Allocation・counter・Goods Order Itemを変えずにCaseを記録し、同じtransactionでReceiptを `REVIEW_REQUIRED`（200）にする（§42 のOrder `AWAITING_PAYMENT` の照合が同じCaseへ収束する）。このときのCaseのINSERTは、`REL-REC-021` と同じく `UNIQUE(dedupe_key)` の競合でtransactionを中止しない形で行い（複合Orderの2件のCaseのそれぞれ）、既存Case（§42 の照合や `SPEC-110` `API-ORD-002` が先に記録したものを含む）へ収束したうえでReceiptの記録を続ける。
  - `status=complete` かつ `payment_status=paid`（Stripe側の成功と失効の矛盾。`expired` のSessionは `complete` にならないため、Stripeの契約からの逸脱か取り違えでしか生じない）: `REL-PAY-018` のReview記録のtransactionで、`condition` を `EXPIRED_EVENT_SESSION_PAID` として記録する（Order `REVIEW_REQUIRED`、Case、Receipt `REVIEW_REQUIRED`）。同じSessionの `checkout.session.completed` は、その後も `REVIEW_REQUIRED` のOrderを確定できる（`REL-PAY-017`）。
  - それ以外（lookupの失敗、`open`、`expired` で `unpaid` でない、`complete` で `paid` でない、応答の形の不一致）: Order・資源を変えず、Receiptを `FAILED_RETRYABLE`（500）にする（`PAY-FLR-003`、`REL-WHK-004`）。
  - lockの後のStateが `AWAITING_PAYMENT` でなければ、lookupの結果を使わず、そのStateの行に従う。ただし、lookupが `status=complete` かつ `payment_status=paid` で、lockの後のStateが終端（`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`）なら、`REL-PAY-018` のReview記録のtransactionで `REL-REC-022` のCaseを記録し、Receiptを `REVIEW_REQUIRED`（200）にする（`SPEC-070` `PAY-WHK-013`）。lookupをしていないのにlockの後のStateが `AWAITING_PAYMENT` の場合は、Receiptを `FAILED_RETRYABLE` にする。
  - `API-WHK-001` のrequestで、lookupの後、業務のtransactionを始める時点でsoft budget（§9）を過ぎている場合は、lookupの結果（失敗を含む）をいつ得たかによらず、業務のtransactionを始めず、Receiptを `FAILED_RETRYABLE` にする（再送された同じEventの処理がやり直す）。
- `PREPARED`: `REL-PAY-018` のReview記録のtransactionで、`condition` を `ORDER_PREPARED` として記録する。lookupは要らない。
- `REVIEW_REQUIRED`・`CONFIRMED`・`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`（上の `AWAITING_PAYMENT` の箇条の終端の例外を除く）: Order・Caseを変えず、Receiptを `IGNORED`（200）にする。lookupは要らない。`REVIEW_REQUIRED` から `EXPIRED` への遷移はなく（`SPEC-070` `PAY-ORD-002`）、回復は既存のReviewが扱う。`CONFIRMED` は巻き戻さない（`PAY-WHK-012`）。

---

# Part VII — Refund Reliability

## 24. Refund Request Recovery

**REL-RFD-001:** Refund Record `REQUESTED`をDBへcommitできない場合はStripe Refundを開始しない。

**REL-RFD-002:** Refund call timeout / response lossは同じRefund Record、同じBusiness Cause、同じStripe idempotency keyを使用する。

**REL-RFD-003:** initial + 2 same-key write attempts、または20秒経過で結果を確定できない場合、Provider writeを停止し、Refundを`REVIEW_REQUIRED`または上流許可stateへ保持してread-only reconciliationへ移す。

**REL-RFD-004:** Provider result unknownで2件目のRefund Record、別idempotency key、別full Refundを発行しない。

## 25. Refund Reconciliation

Refund `REQUESTED` / `PENDING` / `REVIEW_REQUIRED`は2分ごとにscanする。

- 最初の30分: 2分cadence
- 30分〜6時間: 30分cadence
- 6時間超過: automatic provider lookupを停止しmanual review required

Authority照合結果:

- success: same Refund Recordを`SUCCEEDED`
- definitive failure: `FAILED`
- provider object exists but pending: `PENDING`
- amount / currency / correlation mismatch: `REVIEW_REQUIRED` + Case
- no safe conclusion: state保持 + Case

**REL-RFD-005:** Financial Refund `SUCCEEDED`後のTicket / Reservation / Goods cancellation failureはRefundを巻き戻さず、Domain cancellation incomplete Caseを作る。

---

# Part VIII — Webhook Reliability

## 26. Common Webhook Rules

Stripe / ZeptoMail共通:

**REL-WHK-001:** raw-body signature verification失敗はretryable Business failureではなく`SECURITY_FAILURE`である。Business Receipt / Domain stateを変更しない。

**REL-WHK-002:** verified Event ID（Stripe）/ `webhook_request_id`（ZeptoMail）でdedupeする。duplicate deliveryは既存processed resultへ収束する。

**REL-WHK-003:** handler DB temporary failureでverified receiptを安全にpersistできない場合は5xxを返しProvider retryを許容する。Provider retry回数を外部事実として仮定しない。

**REL-WHK-004:** verified receiptをpersist済みだがBusiness processingだけが一時失敗した場合、Receiptを`FAILED_RETRYABLE`相当へ保存し、内部retry queueへ移す。Stripe WebhookのReceiptの結果の確定（`FAILED_RETRYABLE` の保存を含む）は、Webhook requestでも §27 の内部retryと §42 の照合workerでも、`SPEC-110` §32 手順16 の条件付き更新（処理の始めに作成・引き継ぎ・読取りで得た `processing_state` と `updated_at` を条件とする）で行う。0行の処理は、同じtransactionのDomainの変更をROLLBACKし、Receiptを変えず、そのjobのretryを予約しない（Receiptの現在の状態に従い、`FAILED_RETRYABLE` なら §42 の次の周期が拾う）。

**REL-WHK-005:** permanently inconsistent / poison eventは`REVIEW_REQUIRED`へ永続化できた場合、同一eventをProvider retryだけで無限処理させず成功HTTPを返してinternal reviewへ隔離してよい。

## 27. Stripe Webhook Internal Retry

- soft processing budget: 6秒
- hard handler deadline: 8秒
- internal retry: 5秒 initial、×2、cap 5分、full jitter、6 attempts、30分max

**REL-WHK-006:** Stripe Event orderingを信用せず、retry時もcurrent Stripe object authorityとOrder current stateを再評価する。

**REL-WHK-007:** amount / currency mismatch、unresolved Payment Binding、terminal Orderとpaid resultの矛盾はblind retryではなくConsistency Reviewへ送る（Webhookでの扱いは `REL-PAY-018`・`REL-PAY-019`・`REL-WHK-010`）。

**REL-WHK-010:** Stripe Webhookの `checkout.session.completed`・`checkout.session.expired` で、Checkout Session IDが `app.payment_bindings` のどの行にも当たらない場合（`SPEC-070` `PAY-CHK-005`、`REL-WHK-007` のunresolved Payment Binding）は、次のとおりとする（`UCR-150-012`）。

- Order・Payment Binding・Allocation・権利を変えず、Stripeの照会（`SPEC-110` §32 手順13）を行わない。`client_reference_id`・metadataでOrderやCheckout Attemptを引かない（`SPEC-070` §10 の4、`PAY-CHK-004`、`SPEC-140` `SEC-PAY-010`）。
- `checkout.session.completed`: Receiptを `SPEC-110` §32 手順16 の条件付き更新で `REVIEW_REQUIRED` にし、HTTP応答は §32.2 の `REVIEW_REQUIRED` の行（200）とする（`REL-WHK-005`、`SPEC-140` `SEC-PAY-011`）。`FAILED_RETRYABLE` にして待たない。自システムのCheckout Sessionは、Payment Bindingのcommitの後にだけURLをCustomerへ返す（`SPEC-070` `PAY-CHK-003`、`SPEC-110` §29 手順12）ため、Bindingの保存より前に自システムのSessionが支払われて完了することはなく、待ってもこのSessionのBindingは現れない。
- `checkout.session.expired`: Receiptを同じ条件付き更新で `IGNORED` にし、HTTP応答は §32.2 の `IGNORED` の行（200）とする。`webhook.stripe.correlation_failed` は出さない（`webhook.stripe.processing_completed` の結果を `IGNORED` とする）。失効したSessionでは支払が成立しない（`SPEC-070` `PAY-CHK-007`）ため、このEventで記録すべき支払はない。Bindingの保存は §21.2 の照合でも行われ、bindの前のlookupが `open` を返した後、transaction Bでbindするまでの間にSessionが失効しうる（`REL-PAY-014`）ので、このEventの後に同じSessionのBindingが保存されることがある。その場合、Orderは `AWAITING_PAYMENT` のまま残るが、Webhookの再処理には頼らず、§42 のOrder `AWAITING_PAYMENT` の照合（Payment Deadline + 5分から5分ごと）がStripe Authorityで支払がないことを確かめて失効と解放を行う。同じEventの再受信は、Receiptの既存の結果（`IGNORED`）を返す（`SPEC-070` `PAY-WHK-008`）。
- どちらのEventでもConsistency Review Caseを作らない。Case表は対象FKの少なくとも1つを要し（`SPEC-100` §43）、Sessionに結びつくBusiness Databaseの行がないためである。§43 の `WEBHOOK_CORRELATION_UNRESOLVED` は本規則では使わない。`completed` の追跡はReceiptの `REVIEW_REQUIRED`（`SPEC-100` §22 の `ix_webhook_receipts_retry`）と、`SPEC-160` §30 の `webhook.stripe.correlation_failed`（`failure_class=CONSISTENCY_FAILURE`）による。
- Bindingのない自システムのSessionは支払われない。Bindingのない `checkout.session.completed` は、本システム以外が同じStripe accountに作ったSessionか、欠陥を示す。Bindingのない `checkout.session.expired` は、bindされずに失効した自システムのSession（§21.2 の判定不能、`SPEC-110` §29 のtransaction Bの不成立、`REL-PAY-014` で `FAILED` にしたAttemptのSession）と、上の失効の後にbindされるSessionでも生じ、通常の経路で起こりうるため `REVIEW_REQUIRED` にしない。

**REL-WHK-011:** Stripe Webhookの `refund.created`・`refund.updated`・`refund.failed` で、EventのRefund IDが `app.refund_records` のどの行の `stripe_refund_id` にも当たらない場合（`SPEC-070` §40 の未知のRefund）は、次のとおりとする（`UCR-150-013`）。

- Order・Refund Record・Payment Binding・Allocation・権利を変えず、Refund Recordを作らない。Stripeの照会（`SPEC-110` §32 手順13）を行わない。PaymentIntent・Charge・metadataでOrderやPayment Bindingを引かない（`SPEC-070` `PAY-RFD-006`、`SPEC-140` `SEC-PAY-010`）。
- Receiptを `SPEC-110` §32 手順16 の条件付き更新で `REVIEW_REQUIRED` にし、HTTP応答は §32.2 の `REVIEW_REQUIRED` の行（200）とする（`REL-WHK-005`、`SPEC-140` `SEC-PAY-011`）。`FAILED_RETRYABLE` にして待たない。システム外で作られたRefundに対応するRefund Recordは、待っても現れない。
- Consistency Review Caseを作らない。追跡はReceiptの `REVIEW_REQUIRED` と、`SPEC-160` §30 の `webhook.stripe.correlation_failed`（`failure_class=CONSISTENCY_FAILURE`）による。
- 同じEventの再受信は業務処理をしない（`SPEC-110` §32 手順8）。
- Refund Recordを作る経路が実装されていない間は、どのEventもこの場合に当たるため、実装は `app.refund_records` を読まずに本規則を適用してよい。Refund Recordを作る経路（`SPEC-070` §39）を使えるようにする前に、対応する行があるEventの処理と、Refund IDを保存する前に届いた自システムのRefundのEventの扱いを定めて実装する。後者に本規則を適用すると、自システムのRefundの結果が `REVIEW_REQUIRED` のまま同期されない。

## 28. ZeptoMail Webhook Internal Retry

**REL-WHK-008:** ZeptoMail Webhook DB temporary failureは同じ`webhook_request_id`のreceipt（`event_message` の要素ごと。`SPEC-120` §28.1）へ収束し、5秒 initial、×2、cap5分、6 attempts、30分maxでinternal retryする。

**REL-WHK-009:** unmatched Provider Correlation Key / attempt correlationは10分ごとに最大6回、1時間まで再照合し、解決しなければCaseを作る。再照合は、receiptに設定済みの `email_delivery_attempt_id`、または保存した `provider_correlation_key` と `provider_message_id` で `SPEC-120` §28.2 の順に行う（provider callの途中に届いて未適用のreceiptを含む）。source Business Transactionは変更しない。

---

# Part IX — Ticket / QR / Check-in Reliability

## 29. QR Provisioning / Display / Rotation

**REL-TQR-001:** QR初回provisionのparallel requestはactive-token partial uniqueをauthorityとし、winnerだけが新Tokenを作成する。loserはexisting Active Tokenを再読込して返す。

Entry Ticketのloserは、再読込したTokenを、そのときのOwner・OrderのState・Ticket State・Check-inとTokenの復元可否を `SPEC-110` §33 `API-TKT-003` の順に判定してから返す（`UCR-110-035`）。

**REL-TQR-002:** QR display response loss後のretryはexisting Active Tokenを復号して同じQR payloadを返す。response lossだけを理由にrotationしない。

**REL-TQR-003:** Ticket-specific rotationはTicket rowをlockし、existing Active Token revoke + new Token作成を正規transactionで行う。commit後response lossではretryがcurrent Active Tokenを返し、2回目のrotationを自動実行しない。

`REL-TQR-003` のTicket rowのlockは `FOR UPDATE` とする（`SPEC-100` §48。FK検査が取る `FOR KEY SHARE` と競合させ、`REL-REC-023` のCaseの記録と直列化するため。`UCR-110-035`）。

## 30. QR Key Unavailable / Migration

**REL-TQR-004:** current HMAC / AEAD keyがmissing、unknown version、duplicate current設定なら`SPEC-140`どおりserviceをReadyにしない。plaintext fallbackは禁止する。

**REL-TQR-005:** rotation migration中はcurrent + allowlisted previous versionだけをreadし、新規writeはcurrent versionだけを使用する。

**REL-TQR-006:** active old-version rowは10分ごとにbatch reconciliation対象とする。1 row 15秒deadline内でlock → old decrypt → new digest / re-encryptを同一DB transactionで行う。

**REL-TQR-007:** AES-GCM authentication failure、lookup digest mismatch、Ticket correlation mismatchでは自動new Token発行を行わず、affected TicketをConsistency Reviewへ送りQR display / scanをFail Closedにする。

`REL-TQR-007` の「AES-GCM authentication failure、lookup digest mismatch、Ticket correlation mismatch」は、`REL-TQR-005` で読取りを許可したkey versionの行で起きたものを指す。保護された材料の形が正しくない場合も同じに扱う。Ticket correlationはAEADのAADで検査するため、別のTicketの材料はauthentication failureになる。Entry TicketのCaseは `REL-REC-023` とする。Karaoke TicketのCase（`dedupe_key`・対象FK・`details`）は本書で未定であり、`REL-REC-023` を使わず、Karaoke QRの表示（`SPEC-110` `API-KRK-SELF-003`）または受付を実装する前に定める。Entry TicketのTokenで、行のkey versionが読取りを許可したversionにない場合は、そのQR displayをFail Closed（`SPEC-110` `API-TKT-003` は `503 TEMPORARY_UNAVAILABLE`）にするが、Ticketの不整合と断定せず、要求の経路ではCaseを作らない。§42 の「QR key-version migration incomplete」の照合が扱い、復旧は §50 とする。`SPEC-160` `OBS-TQR-005` の `failure_class` は、前者を `CONSISTENCY_FAILURE`、後者を `SECURITY_FAILURE` とする（`UCR-110-035`）。

## 31. Check-in Response Loss / Concurrency

**REL-TQR-008:** Entry / Karaoke Check-inはTicket row lock + conditional `VALID -> USED` + unique Check-inで1回だけ成立させる。

**REL-TQR-009:** successful commit後HTTP response lossが起きた場合、retry / rescanはTicket `USED`とexisting Check-inを読み、`ALREADY_USED` / existing successful resultへ収束する。新Check-inを作らない。

**REL-TQR-010:** Ticket `USED`なのにCheck-in rowなし、またはCheck-in rowありなのにTicketが`VALID`等の不整合はauto state editせずCaseを作る。

Entry Ticketの `REL-TQR-010` のCaseは、§42 の「Ticket / Check-in consistency」の照合とCheck-inの経路が作る。CustomerのTicketの読取りとQR表示（`SPEC-110` `API-TKT-002`・`API-TKT-003`）は作らない。

**REL-TQR-011:** raw QR token、decrypted token material、HMAC inputをrecovery log、Consistency Review details、Admin UIへ出さない。

---

# Part X — Karaoke Reliability

## 32. Slot Generation

**REL-KRK-001:** Slot batch generationは上流all-or-nothing transactionを維持し、partial generationを成功として返さない。

**REL-KRK-002:** exact duplicate generation retryはdeterministic candidate / unique relationからexisting Slotをreuseする。GiST exclusion conflictは`CONFLICT_LOSER`であり時間をずらして自動生成し直さない。

## 33. Hold Acquisition / Expiration

**REL-KRK-003:** concurrent Hold取得はSlot row lock + active Hold partial uniqueでwinner 1件へ収束し、loserは`SLOT_UNAVAILABLE`相当とする。

**REL-KRK-004:** Hold expiry sweeperは1分cadenceで`ACTIVE`かつ`hold_expires_at <= now`をscanする。ただし関連Order / CheckoutがProvider Result UnknownならSlotを解放せずPayment reconciliationへ送る。

**REL-KRK-005:** 未支払をauthorityから安全に確認できたHoldのみ`EXPIRED`へ進め、Slotを上流許可stateへ戻す。

## 34. Payment / Reservation Recovery

**REL-KRK-006:** late Stripe paidが検出されHoldがterminal、Slotが他Customerへ再利用済みならSlotを奪い返さず、Order / related entityをReviewへ送る。

**REL-KRK-007:** Reservation confirmation retryは同じOrder Item / Hold / Slot relationを使用し、2件目Reservation / Karaoke Ticketを作らない。

**REL-KRK-008:** Reservation cancellationは`API-ADM-KRK-007`の既存preconditionを維持し、unused Ticketのみ取消し、Slotは`SOLD`のままにする。

**REL-KRK-009:** cancellation / Check-in競合はKaraoke Ticketを最初にlockし、winnerの正規結果だけを保持する。

**REL-KRK-010:** Reliability都合で`SOLD -> AVAILABLE`、`CANCELED -> CONFIRMED`、取消済みSlot resaleを追加しない。

---

# Part XI — Goods Reliability

## 35. Allocation / Inventory

**REL-GDS-001:** Goods Allocation / inventory reservationはInventory row lock、counter constraint、Allocation uniqueを使用し、transaction retryでheld / committed quantityを二重増減しない。

**REL-GDS-002:** payment前Order terminal化に伴うAllocation releaseは`HELD -> RELEASED`のwinnerだけがcounterを戻す。既に`RELEASED`なら既存結果を返す。

**REL-GDS-003:** `COMMITTED` AllocationはRefund存在だけで自動releaseしない。

**REL-GDS-004:** inventory counterとAllocation集計が一致しない場合、counterを集計値でblind overwriteせずConsistency Reviewとする。支払前のOrder終端に伴う解放で、counterが当該OrderのHELD数量に足りない場合は `REL-REC-018` による。

## 36. Goods Handoff

**REL-GDS-005:** Handoff `PENDING -> COMPLETED`はGoods Order Item / Handoff rowをlockして一度だけ成立させる。

**REL-GDS-006:** Staff / Admin operationのcommit後response lossはexisting `COMPLETED` resultへ収束し、二重Handoffを作らない。

**REL-GDS-007:** `VOID` / `CANCELED` / non-fulfillable対象はretryで`COMPLETED`へ変えない。

**REL-GDS-008:** completed HandoffをReliability recoveryで`PENDING`へ戻さず、在庫を自動回復しない。

---

# Part XII — Notification / ZeptoMail Reliability

## 37. Worker Cadence / Claim

Email workerのlogical poll cadenceを**15秒**とする。scheduler製品は`SPEC-180`へ委譲する。

**REL-EML-001:** `READY`かつ`next_attempt_at <= now`だけをclaim候補とし、`FOR UPDATE SKIP LOCKED`を使用する。`UNKNOWN_RESULT` のJobはclaimせず、`REL-EML-009` のprobeが `next_attempt_at <= now` の行を `FOR UPDATE SKIP LOCKED` で取得し、`CLAIMED` にせずに1つのshort transactionで照合する（`SPEC-120` §30）。

**REL-EML-002:** Claim Leaseは上流どおり120秒。Claim expiry sweeperは30秒cadenceとする。

**REL-EML-003:** `CLAIMED` expiry時、`provider_called_at IS NULL`なら`READY`へ戻す。`provider_called_at IS NOT NULL`かつAcceptance未確定なら`UNKNOWN_RESULT`へ戻し、`SPEC-120` §28.3 の照合だけを許可する（再送しない）。workerは `provider_called_at` を記録するtransactionでclaimの所有権（`claim_token`）と期限を確かめ、失っていればmarkerを記録せずSend Mail APIを呼ばない（`SPEC-120` §31.2）。

## 38. Recipient Resolution / Rendering

**REL-EML-004:** Auth recipient lookup temporary failureは30秒 initial、×2、cap15分、full jitter、10 attempts / 2hまで自動retryする。

**REL-EML-005:** recipient missing / unverified / Auth Identity missingはblind retryせず`BLOCKED`。current verified recipientへ変更できる条件は`SPEC-120`を維持する。

**REL-EML-006:** rendering failureは`BLOCKED` + Consistency Review。空文字や架空値で送信しない。

## 39. ZeptoMail Provider Retry

**REL-EML-007:** ZeptoMailのrate limit応答が「未受理」と明確な場合だけ新Delivery Attempt / 新Provider Correlation Keyを作ってよい（応答の形は `SPEC-120` `OPEN-MAIL-3`）。30秒 initial、×2、cap10分、8 attempts / 45分を上限とする。

**REL-EML-008:** timeout / reset / 5xx、および `SPEC-120` §26 で対応が確定していない応答は`UNKNOWN_RESULT`であり、Send Mail APIを再度呼ばず、same Delivery AttemptのProvider Correlation Keyで照合する。

**REL-EML-009:** Unknown Resultの照合は、最初4時間は30秒 exponential cap30分、最大8 probe、その後は1時間fixed ±10% jitterで最大18 probe、初回provider callから22時間までとする。各probeは、受信済みの署名検証済みWebhook receiptの適用を確かめる（そのAttemptに一致する `UNMATCHED` のreceiptを含む。provider callの途中に届いたreceiptはここで適用される。`SPEC-120` §28.2・§28.3）。ZeptoMailのProvider Result Lookup（Email Logs API）は使わない（`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。receiptがないことを未送信の証拠にしない。22時間の期限の処理（`REL-EML-010`）はprobeの回数によらず行う。次のprobeの予定は、上のcadenceの次の時刻と期限の時刻（初回provider call + 22時間）のうち早い方とし、cadenceのprobeを使い切ったら期限の時刻とする（`SPEC-120` §30）。

**REL-EML-010:** 22時間で未解決なら自動probeを停止し`BLOCKED` + `EML_PROVIDER_RESULT_UNRESOLVED` Caseとする。新Attempt / 新Provider Correlation Keyを作らず、再送しない（`SPEC-120` §25.1）。`BLOCKED` の後、または22時間を過ぎて `BLOCKED` にする前に照合されたverified webhook eventは、Attempt / Notification / Jobへ自動で適用せず、receiptを残してCaseの根拠にする（`SPEC-120` §28.3、G-d6）。Administratorが §53 の `API-ADM-REC-006` を明示的に実行した場合だけ、同じAttemptに一致したそのreceiptでProvider Acceptanceを確立し、`SENT` / `CLOSED` へ進めてよい（G-d6の変更。利用者の決定、2026-12-23）。

Business DBの復元（`SPEC-180` §67）の後は、Email Workerと §54 のMissing Notification Request recoveryを止めたまま、復元したDBのsource Business stateの欠けた通知を `BLOCKED` として1回補完し（`SPEC-120` §25.2 の3）、`CLOSED` 以外のすべてのJobを `BLOCKED` + `EML_PROVIDER_RESULT_UNRESOLVED` Caseにし（result `PREPARED` のAttemptは `UNKNOWN` にし、Jobの `last_failure_class` を `RESTORE_UNVERIFIED` にする）、自動で送信・retryしない（`SPEC-120` §25.2）。`RESTORE_UNVERIFIED` のJobの `API-ADM-EML-004` は、Administratorが復元点より後に送っていないことを確かめたという明示（`restore_unsent_confirmed: true`）がなければ拒否される。復元点より後の送信の記録は復元したDBに残らないため、restore後のreconciliationでEmailを再送してよいと判定しない。

**REL-EML-011:** `SENT`をblind resendしない。Provider delivery failure / bounceは`SENT`を`FAILED_RETRYABLE`へ戻さない。

## 40. Notification Request Generation Missing

**REL-EML-012:** committed Business Eventに期待Notification Requestが欠落しているかを5分cadenceで照合する。

**REL-EML-013:** source state、Notification Type、recipient profile、deterministic `business_cause_key`、render contextを上流Ruleから一意に再導出できる場合だけNotification Request / Delivery Jobを補完する。

**REL-EML-014:** 補完時にOrder confirmation、Ticket issuance、Reservation confirmation、Inventory update、Refundを再実行しない。

**REL-EML-015:** same Business Causeに異なるrecipient / render contextが存在する場合は上書きせずConsistency Reviewとする。

---

# Part XIII — Reconciliation / Stuck Detection

## 41. Reconciliation General Rule

**REL-REC-001:** reconciliationはBusiness Databaseを起点に対象rowを選び、必要な場合だけProvider Authorityをserver-to-serverで照合する。Browser stateをauthorityにしない。

**REL-REC-002:** reconciliation batchは1 item 15秒deadline、1 item failureで他itemをrollbackしない。各itemは独立transaction / lock boundaryを持つ。

**REL-REC-003:** automatic repairは「current authorityから結果が一意」で「上流許可transition / constraintをそのまま使用」できる場合だけ実行する。

## 42. Canonical Reconciliation Matrix

| Target | Stuck threshold / cadence | Automatic repair | Detection only / Review |
|---|---|---|---|
| Order `PREPARED` | created 5分超、2分cadence | no-provider-call + resource expiryが明確なら上流terminal処理 | Checkout unknown / resource mismatch |
| Checkout Attempt `UNKNOWN`（`REL-PAY-013` の60秒を過ぎた `PENDING` を含む） | immediate、1分cadence、30分max | same-key result / Binding recovery（bindの前にlookup。`open` は15秒以内の結果に限る）。再利用不能が明確なら `FAILED`（`REL-PAY-014`） | 30分未解決、Sessionの不整合などの即時の判定不能（`REL-PAY-015`） |
| Order `AWAITING_PAYMENT` | Payment Deadline + 5分、5分cadence | unpaid authoritativeならexpiry/release | paid + effect impossible |
| Order `REVIEW_REQUIRED` | 15分cadence、2時間 | authorityが一意なら上流許可transition。Payment Bindingがなく、Checkout Attemptがすべて `FAILED` なら、Providerを呼ばずに `PAYMENT_FAILED` と解放（`REL-PAY-014`） | 2時間未解決 / conflict |
| Stripe Webhook `FAILED_RETRYABLE` | 1分cadence | same event reprocess | 30分 / 6 attempts exhausted |
| Stripe Webhook `REVIEW_REQUIRED` | 15分cadence | authorityだけで一意ならrepair | otherwise manual |
| Refund `REQUESTED/PENDING` | 2分cadence | provider state sync | mismatch / 6h unresolved |
| Refund `REVIEW_REQUIRED` | 30分cadence up to6h | safe authoritative transition | otherwise manual |
| Confirmed Order entitlement completeness | 5分cadence | **No** | missing Ticket / Reservation / Goods effectはCase |
| Ticket / Check-in consistency | 10分cadence | **No** | any atomicity mismatchはCase |
| Karaoke Hold expired | 1分cadence | unpaid certainty時release/expire | payment uncertainty |
| Reservation / Karaoke Ticket relation | 10分cadence | **No** | mismatchはCase |
| Goods Allocation / counter | 10分cadence | terminal HELD releaseだけ | aggregate mismatchはCase |
| Goods Handoff consistency | 10分cadence | already completed convergenceのみ | impossible stateはCase |
| Missing Notification Request | 5分cadence | deterministic補完 | context mismatch |
| Email `UNKNOWN_RESULT` | 15秒worker eligibility + §39 | webhookで照合（再送しない） | 22h unresolved |
| Expired Email claim | 30秒cadence | §37 recovery | repeated crash budget exhausted |
| unmatched ZeptoMail webhook | 10分cadence | correlation foundならapply | 1h unresolved |
| QR key-version migration incomplete | 10分cadence | decrypt+rewrap可能rowのみ | decrypt / digest mismatch |

**REL-REC-004:** `CONFIRMED` Orderに必須Entitlementが欠落する状態は、本来atomic confirmation invariantに反するため、outside-transactionでEntitlementだけを自動生成して正常化しない。

**REL-REC-005:** Ticket `USED` / Check-in mismatch、Inventory aggregate mismatch等、history改ざんを伴う修復は自動化しない。

---

# Part XIV — Consistency Review Case

## 43. Case Reason Classification

`app.consistency_review_cases.reason_code`へ保存するcanonical reason codeを次とする。

```text
AUTH_PROFILE_RELATION_INCONSISTENT
ROLE_ADMIN_SET_INCONSISTENT
PAY_CHECKOUT_RESULT_UNRESOLVED
PAY_BINDING_INCONSISTENT
PAY_CONFIRMATION_INCONSISTENT
PAY_LATE_SUCCESS_RESOURCE_REUSED
REFUND_RESULT_UNRESOLVED
REFUND_DOMAIN_CANCELLATION_INCOMPLETE
WEBHOOK_CORRELATION_UNRESOLVED
ENT_OFFERING_COUNTER_INCONSISTENT
TQR_TOKEN_CORRELATION_INCONSISTENT
TQR_KEY_MIGRATION_FAILED
TQR_CHECKIN_STATE_INCONSISTENT
KRK_HOLD_SLOT_INCONSISTENT
KRK_RESERVATION_TICKET_INCONSISTENT
GDS_INVENTORY_COUNTER_INCONSISTENT
GDS_HANDOFF_STATE_INCONSISTENT
EML_NOTIFICATION_CAUSE_INCONSISTENT
EML_PROVIDER_RESULT_UNRESOLVED
EML_RECIPIENT_RELATION_INCONSISTENT
EML_RENDER_CONTEXT_INVALID
EML_WEBHOOK_UNMATCHED
SECURITY_KEY_VERSION_INCONSISTENT
```

**REL-REC-006:** reason codeをDomain Stateとして使用しない。

§21.2 の照合での `PAY_CHECKOUT_RESULT_UNRESOLVED` と `PAY_BINDING_INCONSISTENT` の使い分けは `REL-PAY-015`、その `dedupe_key` は `REL-REC-020` とする。

Business Confirmation transactionで前提が成り立たず確定しない場合（`REL-PAY-017`）は `PAY_CONFIRMATION_INCONSISTENT` とし、その `dedupe_key` は `REL-REC-021` とする。

Webhookで確定へ進まない場合（`REL-PAY-018`・`REL-PAY-019`）のうち、表の `condition` があるものは `PAY_CONFIRMATION_INCONSISTENT` とし、その `dedupe_key` は `REL-REC-021` とする。未支払側の終端のState（`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`）のOrderへの支払の成功（`REL-PAY-018`、`REL-PAY-019` の終端の例外）は `PAY_LATE_SUCCESS_RESOURCE_REUSED` とし、その `dedupe_key` は `REL-REC-022` とする。このreasonは、解放済みの資源が実際に再利用されたかを問わず、終端のOrderだけに使う（終端でないOrderの資源の不足・再利用は `REL-PAY-017` の `PAY_CONFIRMATION_INCONSISTENT`）。Payment Bindingへ解決できないSession（`REL-WHK-010`）はCaseを作らず、`WEBHOOK_CORRELATION_UNRESOLVED` を使わない。

Entry TicketのQR Tokenを復元できない場合（`REL-TQR-007`）は `TQR_TOKEN_CORRELATION_INCONSISTENT` とし、その `dedupe_key` は `REL-REC-023` とする。

## 44. Dedupe / Snapshot / Lifecycle

**REL-REC-007:** `dedupe_key`は同一incidentのretryで同じCaseへ収束するdeterministic keyとする。

Canonical form:

```text
r150:<reason_code>:<primary_entity_type>:<primary_public_ref>:<cause_discriminator>
```

`cause_discriminator`は既存immutable Business Cause、Provider Event ID、Refund Record ref、key version等、安全な一意原因を使う。Secret / raw QR / Emailは含めない。

**REL-REC-008:** `details`へ保存するcurrent state snapshotはallowlisted state、public refs、amount / currency、provider status category、timestampだけに限定する。provider raw body、Secret、full Email、raw QR、Internal IDを保存しない。

**REL-REC-009:** `resolved_at IS NULL`をunresolvedとし、Case自体をOrder / Notification等の正常stateへ混ぜない。

**REL-REC-010:** automated recoveryとmanual recoveryは対象Entityを同じlock orderで再取得し、Case作成時snapshotではなくcurrent stateをpreconditionにする。

**REL-REC-011:** Caseがstaleでcurrent stateが既に正規状態へ収束している場合、source stateを変更せずpost-verification後にCaseをresolveしてよい。

**REL-REC-012:** Case resolutionはsource historyを削除しない。Recovery成功後にAuthority + Domain Invariantを再検証してから`resolved_at`を設定する。

**REL-REC-013:** resolved後に別immutable causeで同種障害が再発した場合は新しい`cause_discriminator`で新Caseを作る。同じincidentのretryで新Caseを増やさない。

**REL-REC-016:** `AUTH_PROFILE_RELATION_INCONSISTENT` の `dedupe_key` は次の形とする（`REL-REC-007` の具体化。このreasonに限り `primary_public_ref` の位置にPublic ReferenceではなくAuth Subjectを置く）。

```text
r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:<auth_subject>:epoch-<n>
```

- `<auth_subject>` は小文字のcanonical UUIDとする。
- `<n>` は、同じreason・同じ `auth_subject` のresolved Case（`resolved_at IS NOT NULL`）の件数 + 1（10進、先頭0なし）とする。件数は、0件を観測した再selectと同じ文（同じsnapshot）で数える。resolved Caseは削除されず（`SPEC-100` §12）、resolveは一方向なので、unresolvedの間は同じ値になる（このreasonのCaseの `resolved_at` を設定するのは `API-ADM-REC-007`（`REL-REC-017`）だけであり、`resolved_at` をNULLに戻す操作は定義されていない。`SPEC-110` §49はmark-fixed only / generic state writeを提供しない）。
- 同時実行は同じ `<n>` を計算し、`UNIQUE(dedupe_key)` で1件に収束する。resolve後の再発は `<n>+1` で新しいCaseになる（`REL-REC-013`）。
- 0件の観測とresolveが競合しても、同じincidentのCaseは増えない。件数と0件の観測は同じsnapshotなので、観測のsnapshotより後にcommitされたresolveは件数に入らない。そのrequestはresolveされたCaseと同じ `<n>` を計算し、INSERTがそのresolved Caseの `dedupe_key` と競合して、`REL-AUTH-009` のとおり既存Caseへ収束して409とする（resolve前の観測）。観測のsnapshotより前にcommitされたresolveは件数に入り、そのrequestは新しい `<n>` のCaseを作る（resolve後の再発。`REL-REC-013`）。
- 後者が再発である理由: 件数に入ったresolveが `REL-REC-017` (i) によるなら、Business APIはProfileを削除せず `auth_subject` を更新しない（`SPEC-100` §12、`DB-AUTH-003`）ので、そのProfile rowは観測の文からも見える。それでも0件を観測したなら、`REL-REC-017` の収束確認の読取りより後に起きた、別のout-of-bandな削除・変更である。(ii) によるときも、0件の観測はresolveより後なので再発として扱う。
- この `dedupe_key` はraw Auth Subjectを含むため、API応答・`details`・log・metric・alert・Audit Event（target refを含む）・dashboard・trace attributeへ出さない（`SPEC-100` `DB-XFN-004`）。HMAC指紋（`SPEC-160` §11）は使わない（`OBS-COR-005`）。

**REL-REC-018:** 支払前のOrder終端に伴うEntry / Goods Allocationの解放（`REL-GDS-002`、`SPEC-100` §19・§40・§48。Customerの取消 `SPEC-110` `API-ORD-002` と、reconciliationによる失効・支払不成立を含む）は、Entry Ticket Offering / Goods Inventoryのrowをlockした後、counterを変える前に、同じtransactionで、各対象の `held_quantity` が当該Orderの `HELD` Allocationの数量の合計以上であることを確かめる。不足する対象が1つでもあれば次のとおりとする（`UCR-150-006`）。

- Order、Allocation、counter、Goods Order Itemを変えない。counterを集計値で上書きしない（`REL-GDS-004`、`REL-REC-005`）。Caseの起票は当該Operationの業務更新ではないため、解放のtransactionではTransport Idempotencyの記録（`SPEC-110` §18.1）を書かない（`SPEC-110` `API-ORD-002` がProvider操作の前に確定した記録は残る。同じkeyの再送は、記録がなければ初回、あればreplayとして現在の状態で再評価され、どちらも同じCaseへ収束する）。
- 不足した対象の種類ごとにCaseを1件起票する。Entry Ticket Offeringはreason `ENT_OFFERING_COUNTER_INCONSISTENT`、Goods Inventoryは `GDS_INVENTORY_COUNTER_INCONSISTENT` とする。複合Orderで両方が不足すれば2件になる。Caseは同じtransactionでcommitしてから結果を返す。errorを返すことを理由にrollbackしない（`REL-AUTH-009` と同じ）。
- 同じincidentの再試行（Customerの再送、reconciliationの次のcadence）は `REL-REC-019` のkeyで既存Caseへ収束する。`UNIQUE(dedupe_key)` の競合は `REL-DB-002` のknown idempotent duplicateとして既存Caseへ収束し、既存Caseがresolvedでも結果は同じとする（後続の再試行はcurrent stateで評価し直す）。
- 自動修復はしない。Orderは元のStateのまま残り、counterの不足が解消されるまで解放されない。`SPEC-110` `API-ORD-002` は `409 CONSISTENCY_REVIEW_REQUIRED` を返す。reconciliationはそのitemを失敗として扱い、他のitemを続ける（`REL-REC-002`）。
- counterは対象rowのlockの下で、Allocationと同じtransactionでだけ変わる（`SPEC-100` `DB-ENT-002`、`DB-GDS-004`）ので、確認の後にcounterの `CHECK (held_quantity >= 0)`（`23514`）は発火しない。発火した場合は確認の実装の欠陥であり、`REL-DB-002` のconsistency failureとして `500 INTERNAL_ERROR` とし、Caseへの分類と区別する。CHECKは最後の防御として残す（`SPEC-100` §19）。
- 観測はcommit後の `consistency_review.lifecycle.changed`（`SPEC-160` §22.1、`OBS-REC-004〜008`）による。

**REL-REC-019:** `REL-REC-018` のCaseの `dedupe_key` は次の形とする（`REL-REC-007` の具体化）。

```text
r150:<reason_code>:order:<order_public_ref>:epoch-<n>
```

- primary entityは解放しようとしたOrderとし、Caseの対象FKは `order_id` とする（Case表はOffering / Goodsを指す列を持たない。`SPEC-100` §43）。
- `<order_public_ref>` は小文字のcanonical UUIDとする。`<n>` は、同じreason・同じOrderのresolved Case（`resolved_at IS NOT NULL`）の件数 + 1（10進、先頭0なし）とし、不足を観測したtransactionの中で、Orderのrow lockを保持したまま数える。同じOrderの解放はOrderのrow lockで直列化され、unresolvedの間は同じ値になる。resolve後の再発は `<n>+1` で新しいCaseになる（`REL-REC-013`）。
- `details` は `{"target_refs": [...]}` だけとし、値は不足した対象（そのreasonのEntry Ticket Offering、またはGoods）のPublic Referenceを小文字のcanonical UUIDで昇順・重複なしに並べたものとする（`REL-REC-008`）。数量・counterの値は入れない。
- `details` はCaseを作ったときのsnapshotであり（`REL-REC-008`）、同じkeyの既存Caseへ収束した再試行では更新しない。後の再試行で不足する対象が増えても（例: 最初はOffering Aだけ、次はAとB）、既存Caseの `details` は最初の対象のままとする。調査とpost-verification（`REL-REC-010`〜`REL-REC-012`）は `details` の対象に限らず、Caseの対象FKのOrderについて、そのreasonの全対象（当該Orderの全 `HELD` AllocationのEntry Ticket Offering、またはGoods Inventory）のcurrent stateを確かめ、全対象でcounterが足りることを確かめるまでresolveしない。
- Offering / Goods全体のcounterとAllocation集計の照合（§42の「Goods Allocation / counter」の行）のCaseと、そのkeyは本規則の対象外とする（`UCR-150-004` で定める）。

**REL-REC-020:** `REL-PAY-015` のCase（§21.2 の照合の判定不能）の `dedupe_key` は次の形とする（`REL-REC-007` の具体化。`UCR-150-008`）。

```text
r150:<reason_code>:checkout_attempt:<attempt_public_ref>:epoch-<n>
```

- primary entityは照合したCheckout Attemptとし、Caseの対象FKは `checkout_attempt_id` と、そのAttemptのOrderの `order_id` の両方とする（`SPEC-100` §43）。Orderには `FAILED` の後に複数のAttemptがありうるため、Orderではなく結果の不明の単位であるAttemptをprimary entityにする。
- `<attempt_public_ref>` はCheckout Attemptの `public_ref`（`SPEC-100` §20）とし、小文字のcanonical UUIDとする。`<n>` は、同じreason・同じAttemptのresolved Case（`resolved_at IS NOT NULL`）の件数 + 1（10進、先頭0なし）とし、`REL-PAY-015` のOrder → Attemptのrow lockを保持したまま、Caseを記録するtransactionの中で数える。同じAttemptの照合はOrderのrow lockで直列化され、unresolvedの間は同じ値になる。resolve後の再発は `<n>+1` で新しいCaseになり、`<n>` が2以上の新しいCaseは `SPEC-160` `OBS-REC-005` の `RECURRENCE` とする（`REL-REC-013`）。
- `UNIQUE(dedupe_key)` の競合は `REL-DB-002` のknown idempotent duplicateとして既存Caseへ収束し、既存Caseがresolvedでも結果は同じとする（後続の照合はcurrent stateで評価し直す）。競合でabortしたtransactionには、commitすべき変更が残らないため、rollbackで終えてよい（同じkeyのCaseがあれば、Orderは既に `REVIEW_REQUIRED` か終端のStateである）。
- `details` は `{"condition": <condition>, "provider_status": <provider_status>}` だけとする（`REL-REC-008`）。Session ID、URL、金額・通貨の値は入れない（金額・通貨の不一致の観測値は `SPEC-160` `OBS-PAY-003` のlogにだけ出す）。
- `condition` は次のいずれかとする。`REL-PAY-015` の即時の判定不能で複数が成り立つ場合は、表の上の行を使う。

| reason | `condition` | 意味 |
|---|---|---|
| `PAY_BINDING_INCONSISTENT` | `AMOUNT_MISMATCH` | Sessionの金額がOrderのsnapshotと違う（`REL-PAY-015` の1） |
| `PAY_BINDING_INCONSISTENT` | `CURRENCY_MISMATCH` | Sessionの通貨が違う（同1） |
| `PAY_BINDING_INCONSISTENT` | `EXPIRES_AT_MISMATCH` | Sessionの `expires_at` が `SPEC-110` §29 手順6で送った値と違う（同1） |
| `PAY_BINDING_INCONSISTENT` | `CREATED_EXPIRY_WINDOW_MISMATCH` | `created` + 30分が `expires_at` より後（同1） |
| `PAY_BINDING_INCONSISTENT` | `SESSION_BOUND_TO_OTHER_ORDER` | Session IDが別のOrderのPayment Bindingにある（同2） |
| `PAY_BINDING_INCONSISTENT` | `ATTEMPT_BINDING_SESSION_MISMATCH` | このAttemptのPayment BindingのSession IDが違う（同3） |
| `PAY_CHECKOUT_RESULT_UNRESOLVED` | `ORDER_NOT_PREPARED` | Orderが `PREPARED` でなくbindできない（同4） |
| `PAY_CHECKOUT_RESULT_UNRESOLVED` | `PAYMENT_DEADLINE_PASSED` | Payment DeadlineがDBの現在時刻以前でbindできない（同4） |
| `PAY_CHECKOUT_RESULT_UNRESOLVED` | `RESOURCES_NOT_HELD` | Allocation / Holdが有効でなくbindできない（同4） |
| `PAY_CHECKOUT_RESULT_UNRESOLVED` | `KARAOKE_TIME_CONDITION_FAILED` | Karaokeの時間条件が成立せずbindできない（同4） |
| `PAY_CHECKOUT_RESULT_UNRESOLVED` | `UNRESOLVED_AFTER_30_MINUTES` | 起点から30分を超えて確定しない（`REL-PAY-005`） |

- `provider_status` は `open`・`complete`・`expired`・`unavailable` のいずれかとし、そのitemでread-only lookupが `status` を返していればその `status`、返していなければsame-key result recoveryの応答の `status` を入れる（lookupはsame-key result recoveryの後に呼ぶので、そのitemで最後に得た `status` になる。鮮度の確認（`REL-PAY-014`）で15秒を超えたlookupも、`status` を返していればその値とする）。`REL-PAY-015` の1〜3をlookupの前に判定した場合はsame-key result recoveryの応答の `status`、2・3をlookupの後（transaction Bの読取り、またはPayment Bindingの保存の一意制約（`23505`））で見つけた場合と4はlookupの `status` になる。たとえば応答が `open` でlookupが `complete` なら `complete` とする。same-key result recoveryの応答は保存済みの結果であり、現在の状態とは限らない。そのitemでSessionを得ていない場合（30分を超えてProviderを呼ばなかった場合を含む）は `unavailable` とする。
- `details` はCaseを作ったときのsnapshotであり（`REL-REC-008`）、同じkeyの既存Caseへ収束した再試行では更新しない。調査とpost-verification（`REL-REC-010`〜`REL-REC-012`）は、`details` によらず、対象FKのAttemptとOrderのcurrent stateとStripe Authorityを確かめる。ただし、Attemptが `creation_result=FAILED` の場合は、`FAILED` がStripe Authorityから確定した結果（`REL-PAY-014`。Sessionが `expired` かつ `unpaid` で、`complete` にならない）であり、そのSession IDは保存されず、起点から30分を過ぎた後のProvider操作も行わない（`REL-PAY-005`）ため、Providerを呼ばない。この場合のpost-verificationは、`API-ADM-REC-007` のtransactionで対象FKのOrder → Attemptの順に読み、Attemptが `FAILED` であり、そのAttemptのPayment Bindingの行がなく、Orderが終端のState（`CONFIRMED`・`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`）であることを確かめ、成立すれば収束済みとしてresolveする（`REL-REC-011`）。成立しなければresolveせず `409 CONSISTENCY_REVIEW_REQUIRED` とする（`SPEC-110` `API-ADM-REC-007`）。Attemptが `UNKNOWN` のままのCaseは、この条件ではresolveしない。
- 他の経路がAttemptをprimary entityとして同じreasonのCaseを作る場合も、このkeyを使う（epochの件数を食い違わせないため）。

**REL-REC-021:** `REL-PAY-017` のCase（Business Confirmation transactionで前提が成り立たず確定しない場合）と、`REL-PAY-018`・`REL-PAY-019` の `condition` のあるCase（Webhookで確定へ進まない場合）の `dedupe_key` は次の形とする（`REL-REC-007` の具体化。`UCR-150-011`、`UCR-150-012`）。

```text
r150:PAY_CONFIRMATION_INCONSISTENT:order:<order_public_ref>:epoch-<n>
```

- primary entityは確定しようとしたOrderとし、Caseの対象FKは `order_id` と、確定の根拠の（`REL-PAY-018`・`REL-PAY-019` ではEventのSession IDの）Payment Bindingの `payment_binding_id` の両方とする（`SPEC-100` §43）。Payment successのBusiness Causeは `(Order, authoritative Stripe payment result)`（`SPEC-070` §21）であり、1つのOrderの確定は1回だけなので、Orderをprimary entityにする。同じOrderへの同じincidentの再試行（同じEventの再受信、同じSessionを指す別のEvent、照合、`API-ADM-REC-004`）は、経路によらず同じCaseへ収束する。
- `<order_public_ref>` は小文字のcanonical UUIDとする。`<n>` は、同じreason・同じOrderのresolved Case（`resolved_at IS NOT NULL`）の件数 + 1（10進、先頭0なし）とし、Orderのrow lockを保持したまま、Caseを記録するtransactionの中で数える。同じOrderの確定はOrderのrow lockで直列化され、unresolvedの間は同じ値になる。resolve後の再発は `<n>+1` で新しいCaseになり、`<n>` が2以上の新しいCaseは `SPEC-160` `OBS-REC-005` の `RECURRENCE` とする（`REL-REC-013`）。
- CaseのINSERTは、`UNIQUE(dedupe_key)` の競合でtransactionを中止しない形（`ON CONFLICT (dedupe_key) DO NOTHING` に当たる文）で行い、既存Caseへ収束したうえで（INSERTしなかった場合は、同じtransactionで既存Caseを `dedupe_key` で読み、`SPEC-160` `OBS-REC-004`・`OBS-REC-005` の `DEDUPE` の参照先とする）、同じtransactionでOrderとReceiptの記録（`REL-PAY-017`）を続ける。`REL-REC-020` と違い、競合をrollbackで終えない（Webhookから呼ばれた場合、Receiptの `REVIEW_REQUIRED` が残らず、同じEventの再処理が続くため）。既存Caseがresolvedでも結果は同じとする（後続の再試行はcurrent stateで評価し直す）。
- `details` は `{"condition": <condition>}` だけとし、`<condition>` は `REL-PAY-017` の表、または `REL-PAY-018` の表の値とする（`REL-REC-008`）。金額・数量・counterの値、Offeringなどの対象のPublic Reference、StripeのID、URLは入れない（金額の観測値は `SPEC-160` `OBS-PAY-003` のlogにだけ出す）。
- `condition` は `dedupe_key` に含めない。同じincidentの再試行で観測した `condition` が変わってもCaseを増やさない（`REL-REC-013`）。`details` はCaseを作ったときのsnapshotであり（`REL-REC-008`）、同じkeyの既存Caseへ収束した再試行では更新しない。
- 調査とpost-verification（`REL-REC-010`〜`REL-REC-012`）は、`details` によらず、対象FKのOrderとPayment Binding、そのOrderのAllocation・counter・権利のcurrent stateとStripe Authorityを確かめる。Orderが `CONFIRMED` で §47 のPost verification（`INV-010-02/03/04/07/10`）を満たすか、Orderが未支払側の終端のState（`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`）へ収束し、かつStripe Authorityで確定の根拠のCheckout Sessionが `status=expired` かつ `payment_status=unpaid` であり（支払が成功しておらず、今後も成立しない。`REL-PAY-014`・`REL-PAY-016` の「終了を確認」と同じ基準。`expired` のSessionは `complete` にならない。`SPEC-070` `PAY-CHK-007`）、Stripe上の支払の結果と終端のStateが整合することを確かめた後（§55 のstale Case）にだけresolveする。`CONFIRMED` のOrderが §47 のPost verificationを満たさない場合と、Stripe上で支払が成功しているのにOrderが未支払側の終端のStateにある場合（`SPEC-070` `PAY-WHK-013`。そのCaseは `REL-REC-022`。収束の条件は `UCR-150-012` の範囲外の事項 (1)）は、resolveしない。Orderが `REVIEW_REQUIRED` の間はresolveしない。また、OrderのStateが `CONFIRMED` でも未支払側の終端でも、`details` の `condition` によらず、対象FKのOrderの全Payment Binding（非activeを含む）のうち、Orderを `CONFIRMED` にした（PaymentIntent・Chargeを記録した。`SPEC-100` `DB-PAY-008`）Binding以外（終端のOrderでは全Binding）のCheckout SessionをStripe Authorityで確かめ、いずれも `status=expired` かつ `payment_status=unpaid` であることを確かめられた場合にだけresolveする。支払が成功している場合（二重の支払のおそれ。`REL-PAY-018` の `BINDING_NOT_ACTIVE`）、Sessionが `open` である、または `complete` で `paid` でないなど、支払が今後成立しうる場合（`open` のSessionは `expires_at`（`SPEC-070` §11）の後に失効を確かめるまで待つ）、および照会の失敗などで確かめられない場合は、§47 のPost verificationや上の終端の条件を満たしてもresolveしない（同じOrderの別の `condition` の既存Caseへ収束した場合を含む。回復の操作は `UCR-150-012` の範囲外の事項 (1)）。
- 他の経路がOrderをprimary entityとして同じreasonのCaseを作る場合も、このkeyを使う（epochの件数を食い違わせないため）。その経路の `condition` は、UCRで `REL-PAY-017` または `REL-PAY-018` の表へ加えてから使う。

**REL-REC-022:** `REL-PAY-018`（`REL-PAY-019` の終端の例外を含む）の、未支払側の終端のState（`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`）のOrderへの支払の成功のCase（`SPEC-070` `PAY-WHK-013`、`REL-PAY-012`）は、reasonを `PAY_LATE_SUCCESS_RESOURCE_REUSED` とし、`dedupe_key` を次の形とする（`REL-REC-007` の具体化。`UCR-150-012`）。

```text
r150:PAY_LATE_SUCCESS_RESOURCE_REUSED:order:<order_public_ref>:epoch-<n>
```

- primary entityはOrderとし、Caseの対象FKは `order_id` と、EventのSession IDのPayment Bindingの `payment_binding_id` の両方とする（`SPEC-100` §43）。Payment successのBusiness Causeは `(Order, authoritative Stripe payment result)`（`SPEC-070` §21）である。
- `<order_public_ref>` は小文字のcanonical UUIDとする。`<n>` は、同じreason・同じOrderのresolved Case（`resolved_at IS NOT NULL`）の件数 + 1（10進、先頭0なし）とし、`REL-PAY-018` のReview記録のtransactionの中で、Orderのrow lockを保持したまま数える。`<n>` が2以上の新しいCaseは `SPEC-160` `OBS-REC-005` の `RECURRENCE` とする（`REL-REC-013`）。
- CaseのINSERTは `REL-REC-021` と同じく、`UNIQUE(dedupe_key)` の競合でtransactionを中止しない形で行い、既存Caseへ収束したうえでReceiptの記録を続ける。既存Caseがresolvedでも結果は同じとする。
- `details` は `{}` とする（`REL-REC-008`）。Orderの終端のStateは以後変わらない（`SPEC-070` `PAY-ORD-001`）ので、Caseの対象FKのOrderで確かめる。StripeのID、金額、URLは入れない。
- 本書はこのCaseの収束条件を定めない。Orderは終端から変わらず、支払を返す操作（`SPEC-070` §38 は `CONFIRMED` を前提とする）がないため、`API-ADM-REC-007` は再検証不成立として `409 CONSISTENCY_REVIEW_REQUIRED` を返し、Caseはunresolvedのまま `SPEC-160` `OBS-ALT-023`・`OBS-ALT-024` の対象になる（`UCR-150-012` の範囲外の事項 (1)）。
- 他の経路が同じreasonのCaseを作る場合も、このkeyを使う。

**REL-REC-023:** Entry Ticketの `REL-TQR-007` のCase（読取りを許可したkey versionのActive QR Tokenを復元できない場合）の `dedupe_key` は次の形とする（`REL-REC-007` の具体化。`UCR-110-035`）。

```text
r150:TQR_TOKEN_CORRELATION_INCONSISTENT:entry_ticket:<ticket_public_ref>:epoch-<n>
```

- primary entityはEntry Ticketとし、Caseの対象FKは `entry_ticket_id` だけとする（`SPEC-100` §43）。QR TokenはPublic Referenceを持たず、Active Tokenは1つのTicketに1件なので（`ux_qr_tokens_entry_active`）、Ticketをprimary entityにする。
- `<ticket_public_ref>` は小文字のcanonical UUIDとする。`<n>` は、同じreason・同じTicketのresolved Case（`resolved_at IS NOT NULL`）の件数 + 1（10進、先頭0なし）とし、Caseを記録するtransactionの中で、INSERTの前にActive Tokenを読み直す文と同じ文（同じsnapshot）で数える。TicketのrowをlockせずにQRを表示するため、`REL-REC-016` と同じ数え方にする。同時実行は同じ `<n>` を計算して `UNIQUE(dedupe_key)` で1件に収束し、観測とresolveが競合した場合は、resolveされたCaseへ収束する。resolve後の再発は `<n>+1` で新しいCaseになり、`<n>` が2以上の新しいCaseは `SPEC-160` `OBS-REC-005` の `RECURRENCE` とする（`REL-REC-013`）。
- 起票の条件は、QRを表示できるTicket（`SPEC-110` §33 `API-TKT-003` の1〜3に当たらない）の、読取りを許可したkey versionのActive Tokenを復元できないこととする。Caseを記録するtransactionの中で、この条件を次の順に2回確かめ、両方で成り立つ場合にだけ起票する（途中でrotationされたTokenについて起票しない）。
  1. INSERTの前に、Owner・OrderのState・Ticket State・Check-in・Active Token・件数を1つの文で読み直して復元を試す。条件が成り立たなければINSERTしない。
  2. CaseをINSERTする。Ticketを指すFKの検査がTicket rowへ `FOR KEY SHARE` を取り、`COMMIT` まで保持するため、rotation（`REL-TQR-003`）とCheck-in（`REL-TQR-008`）の `FOR UPDATE` と直列化する。先に始まったrotationがあればINSERTがその終了を待ち、INSERTの後に始まるrotationはCaseの `COMMIT` を待つ。
  3. INSERTの後に、別の文（新しいsnapshot）で1と同じ値（件数を除く）を読み直して復元を試す。条件が成り立たなければ、またはActive Tokenが1で読んだものと別（rotationまたは再暗号化）であれば、INSERTを取り消してCaseを残さない（lifecycle eventも出さない）。
- 3で別のTokenに替わっていて、そのTokenも復元できない場合（起票の条件が成り立つ場合）は、INSERTを取り消した後、同じtransactionの中で1から（件数も数え直して）1回だけやり直し、そのTokenの `condition` で記録する。替わる前のTokenの `condition` を残さない。やり直しの3でも、さらに別の復元できないTokenに替わっていた場合は、起票せず `503 DATABASE_TEMPORARY_FAILURE` とする（lifecycle eventを出さない。再要求が、そのときのTokenについて1から行う）。
- 条件が成り立たず起票しなかった場合の応答は、そのことが分かった読み直しの値で、`SPEC-110` §33 `API-TKT-003` の4に従う。3の時点で既存Caseへ収束していた場合も同じ値で答え、その既存Caseを変えず、`DEDUPE` のlifecycle eventも出さない（表示できるTokenの観測であり、Caseの再観測ではないため）。
- 3で条件が成り立った後に、既存Caseへ収束した要求（FKの検査がなく、Ticket rowをlockしない）の応答より先にrotationがcommitされても、新しいCaseは増えず、次の表示が新しいTokenを返す。
- Ticket rowをlockした経路（Check-inなど）が同じkeyのCaseを同時に記録して `40P01` または `55P03` になった場合は、`REL-DB-001` に従いtransaction全体を1からやり直す。
- INSERTは競合でtransactionを中止しない形（`ON CONFLICT (dedupe_key) DO NOTHING` に当たる文）で行い、INSERTしなかった場合は既存Caseを `dedupe_key` で読む。既存Caseがresolvedでも結果は同じとする。Caseをcommitしてからerrorを返す。`COMMIT` の結果が不明な場合は `503 DATABASE_TEMPORARY_FAILURE` とし、lifecycle eventを出さない（`SPEC-160` `OBS-REC-007`）。
- `details` は `{"condition": <condition>}` だけとする（`REL-REC-008`）。payload、復号した材料、digest、key version、鍵は入れない（`REL-TQR-011`）。`condition` は `dedupe_key` に含めず、既存Caseへ収束した再試行では `details` を更新しない。

| `condition` | 意味 |
|---|---|
| `AEAD_AUTHENTICATION_FAILED` | AES-GCMの認証に失敗した（Ticket・key versionとのcorrelationの不一致を含む） |
| `MALFORMED_ENVELOPE` | 保護された材料の形が正しくない |
| `LOOKUP_DIGEST_MISMATCH` | 復元したpayloadのlookup digestが行の値と一致しない |

- 調査とpost-verification（`REL-REC-010`〜`REL-REC-012`）は、`details` によらず、対象FKのTicketの現在のActive Tokenを確かめる。次のどちらかを確かめた後にだけresolveする。(i) Active Tokenが、読取りを許可したkey versionで復元でき、lookup digestが一致する（§50 の鍵の復元、または §49 のrotationの後）。(ii) Ticketが終端のState（`USED`・`CANCELED`・`EXPIRED`）であり、QRを表示・受付に使わない。
- 他の経路（Check-inのscan、§42 の照合、key migration）がEntry Ticketをprimary entityとして同じreasonのCaseを作る場合も、このkeyを使う（epochの件数を食い違わせないため）。`condition` の値を増やす場合は、UCRでこの表へ加えてから使う。

---

# Part XV — Manual Recovery Runbooks

## 45. Common Manual Recovery Rule

全manual recoveryは次を満たす。

- Actorはverified Administrator
- `recovery.review`でCase / current stateを参照
- mutationが必要なら`recovery.exception.execute`をoperation-specificに使用
- requestごとにcurrent Roleを再評価
- high-risk operationの既存confirmation UIを維持
- external provider call中にDB transactionをopenしない
- generic SQL editor / generic state editor / constraint disableを提供しない
- `Idempotency-Key`対応operationは同じkeyをresponse loss retryでも維持

**REL-ADM-001:** `recovery.exception.execute`は本章に列挙された明示Recoveryまたは上流で既に明示されたRecoveryだけへ適用する。

**REL-ADM-002:** Administrator / Staff mutationのHTTP response loss時は、同じTransport `Idempotency-Key`があるoperationではkeyを維持し、まず対象detail / current stateを再取得する。current stateが既に期待結果ならexisting resultへ収束し、成否不明のまま新key・別target・反対state mutationを自動送信しない。Idempotency-Keyを持たないCheck-in / Handoff等もDomain single-use / conditional transitionをauthorityとしてcurrent stateへ収束する。

## 46. Runbook — Stripe Checkout Unknown

- **Canonical operation:** `API-ADM-REC-003`（`SPEC-110 §48.5`）
- **Trigger:** Checkout Attempt `creation_result=UNKNOWN`が30分reconciliation後も未解決
- **Required Capability:** `recovery.review`; corrective mutationは`recovery.exception.execute`
- **Precondition:** Order `PREPARED` / `REVIEW_REQUIRED`、same Attempt / Stripe key特定済み
- **Authoritative sources:** Checkout Attempt、Order / Allocation / Hold current state、Stripe server lookup
- **Locks:** Order → Attempt → Allocation/Hold/Slot
- **Allowed action:** existing SessionをBindingして上流preconditionが成立する場合だけActive化、またはProvider非作成が明確ならAttempt failedへ確定
- **Forbidden:** unknownのままnew key / new Session、Hold再生成、Order再作成
- **Business Cause:** existing `(Order, Checkout Attempt)`
- **Success:** exactly 1 Active CheckoutまたはProvider非作成が明確な状態
- **Unknown behavior:** Case unresolved維持
- **Failure:** no mutation、current state保持
- **Post verification:** active Binding <=1、amount/currency一致、Karaoke時間条件一致
- **Case resolution:**上記Invariantが成立しunknownが消えたときのみ

専用Admin recovery mutationは `API-ADM-REC-003`（`SPEC-110 §48.5`）としてCanonical化済みである。

## 47. Runbook — Payment Confirmation Mismatch

- **Canonical operation:** `API-ADM-REC-004`（`SPEC-110 §48.5`）
- **Trigger:** Stripe paidだがBusiness Confirmation未成立 / Order `REVIEW_REQUIRED`
- **Capability:** `recovery.review` + corrective mutation時`recovery.exception.execute`
- **Authority:** verified Stripe current Payment / Session、Payment Binding、Order snapshot、Allocation / Hold、Ticket / Reservation / Goods current state
- **Locks:** `SPEC-100` Payment Confirmation lock order
- **Allowed:**上流 `REVIEW_REQUIRED -> CONFIRMED` を同じBusiness Confirmation transactionで成立させる、または未支払が確定した場合のみ上流許可terminalへ進める
- **Forbidden:** terminal `CANCELED/EXPIRED/PAYMENT_FAILED -> CONFIRMED`、missing entitlementをtransaction外で個別生成、resource奪回
- **Success:** Orderと全mandatory effectが同一transactionで一致
- **Unknown:** unresolved Case
- **Post verification:** `INV-010-02/03/04/07/10`

専用Admin recovery mutationは `API-ADM-REC-004`（`SPEC-110 §48.5`）としてCanonical化済みである。

## 48. Runbook — Refund Unknown

- **Canonical operation:** `API-ADM-REC-005`（`SPEC-110 §48.5`）
- **Trigger:** Refund `REVIEW_REQUIRED` / 6時間reconciliation未解決
- **Capability:** `recovery.review` + `recovery.exception.execute`
- **Authority:** existing Refund Record、Order / Payment Binding、Stripe Refund current state
- **Locks:** Refund Record → Order、Domain cancellation時は対象Domain lock order
- **Allowed:** existing Refund Recordへprovider resultをcorrelateして`PENDING/SUCCEEDED/FAILED`へ上流許可transition
- **Forbidden:** 2件目Refund、別keyでfull refund、amount推測、financial success rollback
- **Idempotency:** existing Refund Business Cause / Stripe key
- **Success:** exactly 1 financial outcome safely correlated
- **Unknown:** no write retry、Case unresolved
- **Post verification:** no duplicate live full Refund、amount/currency一致

Result reconciliation専用operationは `API-ADM-REC-005`（`SPEC-110 §48.5`）としてCanonical化済みである。新規Refund開始自体は既存`API-ADM-PAY-001`を使用する。

## 49. Runbook — QR Token Compromise / Rotation

- **Trigger:** Token compromiseが確認済み、またはdecrypt failure rowの明示Recovery
- **Capability:** `recovery.exception.execute`
- **Authority:** Ticket current state、active Token relation、key version configuration
- **Locks:** Ticket row
- **Allowed:** existing `API-ADM-TQR-001`でActive Token revoke + new Token生成
- **Forbidden:** Ticket state / Owner変更、raw token表示、plaintext fallback
- **Success:** active Token exactly 1、新Token current key version、旧Token `REVOKED`
- **Unknown DB commit:** current Active Tokenを再読込し2回目rotationしない
- **Post verification:** old scan=`TOKEN_REVOKED`、new display可、Ticket history unchanged

## 50. Runbook — QR Cryptographic Migration Failure

- **Trigger:** old-version decrypt / digest validation failure
- **Capability:** `recovery.review`; token-specific replacementは`recovery.exception.execute`
- **Authority:** Secret store key versions、QR row metadata、Ticket current state
- **Allowed:** missing legitimate old keyを安全なSecret recoveryで復元後migration再実行、またはaffected Ticketへexisting QR rotationを明示実行
- **Forbidden:** unknown keyをcurrent keyでdecrypt、ciphertext無視、automatic new token、raw token export
- **Success:** affected active row current key versionへ正常化、または明示rotation済み
- **Post verification:** lookup digest / AEAD / Ticket correlation valid

## 51. Runbook — Karaoke Reservation Cancellation

- **Trigger:**上流Normal Cancellation causeを満たす運用上の取消
- **Capability:** `recovery.exception.execute`
- **Authority:** Reservation、Karaoke Ticket、Check-in current state
- **Locks:** Ticket → Reservation
- **Allowed:** existing `API-ADM-KRK-007`
- **Forbidden:** used Ticket cancellation、Slot `SOLD -> AVAILABLE`、Hold再利用
- **Success:** Reservation `CANCELED`、unused Ticket `CANCELED`、Slot `SOLD`
- **Response loss:** current state再読込しexisting cancellation resultを返す

## 52. Runbook — Notification Failed / Blocked

- **Canonical operation:** `API-ADM-EML-004`（retry）/ `API-ADM-EML-005`（cancel）（`SPEC-120 §36`）
- **Trigger:** Notification `FAILED_RETRYABLE` + Job `BLOCKED`
- **Capability:** `recovery.review` + retry時`recovery.exception.execute`
- **Authority:** Notification / Job / Attempts、current verified recipient when allowed、source Business state
- **Allowed:** existing `API-ADM-EML-004` retry with `SNAPSHOT`; `CURRENT_VERIFIED`は`SPEC-120`条件だけ。Jobが `RESTORE_UNVERIFIED`（§39）なら、復元点より後に送っていないことを確かめた場合だけ `restore_unsent_confirmed: true` を指定してretryまたはcancelする。送っていた、または確かめられない場合は、どちらもせず `BLOCKED` + Case unresolvedのまま残す（`SPEC-120` §25.2・§34.2）。`API-ADM-EML-005` cancelはProvider Acceptance前のみ
- **Forbidden:** source Business retry、`SENT` resend、`UNKNOWN_RESULT`中recipient変更
- **Success:** Job `READY` scheduled、または後続Provider Acceptanceで`SENT`
- **Failure:** `BLOCKED`維持

## 53. Runbook — Notification Unknown Result

- **Canonical operation:** `API-ADM-REC-006`（`SPEC-110 §48.5`、`SPEC-120 §36.2` のstate / lock / provider / error contractを再利用）
- **Trigger:** Job `UNKNOWN_RESULT`（初回provider callから22時間以内。`REL-EML-009` の自動probeを待たずに、受信済みのverified webhook receiptの反映を確かめるとき）、または、result `UNKNOWN` のAttemptが残るJob `BLOCKED`（`REL-EML-010` の22時間の期限、または §39 のBusiness DB restoreで `BLOCKED` + `EML_PROVIDER_RESULT_UNRESOLVED` Caseになった後、Reviewで同じAttemptに一致した署名検証済みのWebhook receiptを確かめたとき）。`BLOCKED` のJobへは、Administratorが本operationを明示的に実行したときだけ適用し、自動では適用しない（`SPEC-120` §28.3 の「`BLOCKED` のJobの照合」。G-d6の変更、利用者の決定、2026-12-23）
- **Capability:** `recovery.review`; corrective reconciliation mutationは`recovery.exception.execute`
- **Authority:** same AttemptのProvider Correlation Key、verified webhook receipt（`SPEC-120` §28.3。Provider Result Lookupは使わない）
- **Allowed:** same provider resultをlocal persistenceへ反映
- **Forbidden:** 新Provider Correlation Key、recipient変更、blind resend、`SENT` overwrite
- **Success:** Acceptance確定→`SENT/CLOSED`、definitive non-acceptanceが安全に確認され上流が許せばretryable pathへ戻す（retryable pathはJob `UNKNOWN_RESULT` のときだけ。`BLOCKED` のJobは `SENT/CLOSED` だけ）
- **Unknown:** `BLOCKED` + Case unresolved（`BLOCKED` のJobで確立できなければ `409 NOTIFICATION_PROVIDER_RESULT_UNKNOWN`、Jobは `BLOCKED` のまま）
- **Case:** 本operationはCaseを変えない。`EML_PROVIDER_RESULT_UNRESOLVED` Caseは、本operationの成功後に §55 の `API-ADM-REC-007` でresolveする。post-verificationは、本operationで収束したJobを含め、Caseの対象のsource Order / Reservationについて、Caseの理由になったJobのcurrent stateを再検証し、Authority + Domain Invariantが成立してから行う（`REL-REC-010`〜`REL-REC-012`）。本operationが1件成功したことだけを理由にresolveしない

現行Admin APIのUnknown Result reconciliation commandは `API-ADM-REC-006`（`SPEC-110 §48.5`）としてCanonical化済みである。

## 54. Runbook — Missing Notification Request

- **Trigger:** committed source Eventにexpected Business Causeが存在しない
- **Capability:** automatic recovery。manual確認は`recovery.review`
- **Authority:** source Order / Reservation / Refund、Notification Type rule
- **Allowed:** deterministic `business_cause_key`でNotification Request / Jobのみ補完
- **Forbidden:** source transaction再実行、recipientをClient入力で設定
- **Success:** exactly 1 Notification Request / Jobが存在
- **Mismatch:** Case作成し自動補完しない

## 55. Runbook — Consistency Review Recovery

- **Canonical post-verification resolution:** `API-ADM-REC-007`（`SPEC-110 §48.5`）。Case reason別の専用Recoveryは §46〜§48 / §51 / §53 のcanonical operationを使用する。
- **Trigger:** unresolved Case
- **Capability:** read=`recovery.review`;明示mutation=`recovery.exception.execute`
- **Precondition:** current source stateを再取得しCase snapshot依存で操作しない
- **Allowed:** Case reasonに対応する本書 /上流の専用Recoveryのみ。`API-ADM-REC-007` は current authority / Invariant再検証成立時だけ `resolved_at` を設定する
- **Forbidden:** mark-fixed only、generic state write、SQL editor、constraint disable
- **Success:** source Authority / Invariantを再検証した後`resolved_at`設定
- **Stale Case:** sourceが既に正規収束済みならmutationなしでresolve可
- **Case recurrence:**新immutable causeなら新Case

**REL-REC-017:** `AUTH_PROFILE_RELATION_INCONSISTENT` のCaseは、Caseの `auth_subject` について (i) `app.business_profiles` がちょうど1行ある、または (ii) `auth_read.identity_directory`（`SPEC-100` §5.1）が0行（Identity不存在）のときだけ、正規状態へ収束済みとして `API-ADM-REC-007` でresolveできる。どちらでもなければresolveせず `409 CONSISTENCY_REVIEW_REQUIRED` とする。再取得は `API-ADM-REC-007` のtransactionの中で `business_profiles` とDirectoryの読取りで行い、Profile rowはlockしない（provisionはProfileを消さないため）。管理者がProfileを作成・付け替えする操作はない（`REL-ADM-001`）。

## 56. Runbook — Goods Inventory Adjustment / Counter Recovery

- **Canonical operation:** `API-ADM-GDS-005`（`SPEC-110 §47`、fixed server-generated reason code `ADMINISTRATIVE_CAPACITY_ADJUSTMENT` は `SPEC-160 §28.1`）
- **Trigger:** Inventory operational correctionが必要、または`GDS_INVENTORY_COUNTER_INCONSISTENT` Caseがopen
- **Required Capability:** 通常adjustmentは`goods_inventory.manage`; Consistency Reviewの参照は`recovery.review`
- **Precondition:** Goods / Inventory current rowを再取得し、held / committed Allocation集計とcurrent saleable capacityを確認
- **Authority:** `app.goods_inventory` current counters、Goods Allocation history、confirmed Goods Order Item / Handoff state
- **Locks:** Inventory rowをlockし、関連Allocationを必要な範囲で安定順序で参照
- **Allowed action:** existing `API-ADM-GDS-005`（`SPEC-110 §47`）が許可するcapacity adjustmentのみ。adjustment後も`held + committed <= capacity`を満たす
- **Forbidden:** held / committed counter直接編集、Refundだけを根拠に在庫回復、`COMPLETED` Handoffを取り消した扱いにする、allocation history削除
- **Idempotency:** Transport `Idempotency-Key` + current inventory precondition。response loss後はcurrent snapshotを再取得
- **Success:** capacity / held / committed invariant成立、existing allocation / sale history不変
- **Unknown result:**同keyでcurrent stateを再読込し、二重adjustmentを行わない
- **Failure:** counter aggregate自体が不整合ならadjustmentで隠さずCase unresolved維持
- **Post-recovery verification:** allocation aggregate、capacity constraint、Goods Order Item / Handoff整合を再照合
- **Consistency Review resolution:** 原因がcapacity設定だけであり、aggregate historyに矛盾がないことを確認できた場合のみ

## 57. Runbook — Last Administrator Emergency Recovery

§20を使用する。通常`role_assignment.manage` UIからself grant / last-admin revoke protectionを回避しない。

---

# Part XVI — Security Failure Interaction

## 58. Security Failure Matrix

| Failure | Reliability behavior | Forbidden fallback |
|---|---|---|
| Auth verification unavailable | 2 remote attempts内で回復しなければ503 | decode-only JWT |
| Role resolution unavailable | privileged operation停止 | cached Admin Role |
| DB unavailable | mutation停止、Provider write開始禁止 | Client cache authority |
| Webhook signature invalid | 400、Business retry対象外 | unsigned acceptance |
| CSRF failure | 403、mutation未実行 | retry時CSRF skip |
| CORS origin failure | request reject | wildcard credential fallback |
| rate limit exceeded | 429、Domain state unchanged | limiter off / unlimited |
| rate limit store unavailable / timeout | 503 `TEMPORARY_UNAVAILABLE`、Domain state unchanged、再試行しない | limiter off / unlimited / process-local counterだけでの継続 |
| QR key unavailable | display / scan / migration Fail Closed | plaintext fallback |
| required Secret missing | service not Ready | feature-specific verification bypass |
| Security config invalid | service not Ready | warning-only startup |
| key rotation incomplete | affected operation Fail Closed + reconciliation | unknown key fallback |

**REL-SEC-001:** Security control failureは`SECURITY_FAILURE`として分類し、Security control自体の回復後に元Operationを最初からcurrent authorizationで再評価する。

**REL-SEC-002:** Security failure中に「可用性維持」のためcredential expiry、signature、CSRF、CORS、Role、QR crypto、rate limitをskipしない。

## 58.1 Rate limit store failure

rate limitのcontrol semanticsは `SPEC-140` Part XIII、storeのwiringは `SPEC-180` が定義する。本節はstore障害時のReliability behaviorだけを定義する。

**REL-SEC-003:** rate limit storeへの評価1回は250msのdeadlineを持つ。deadline超過、接続不能、実行エラー、メモリ上限による書き込み失敗、scriptの実行不能は、すべて「判定不能」として `503 TEMPORARY_UNAVAILABLE` で拒否する。評価を同じrequestで再実行しない。

**REL-SEC-004:** timeout後にstore側で記録済みか不明な場合も、判定不能として扱う。再実行で同じrequestを二重に数えない。「timeout = 許可」としない（`REL-TMO-003` の「timeout = failure断定」の禁止は、Business結果の不明に適用する規則であり、本節の判定不能には適用しない）。

**REL-SEC-005:** store障害が連続する場合、実装は最大2秒間、storeへ問い合わせず同じ `503 TEMPORARY_UNAVAILABLE` を返す短絡（circuit open）を使用してよい。短絡中もunlimited / process-local counterへ切り替えない。短絡の解除は、storeへの少数の試験呼び出しの成功で行う。

**REL-SEC-006:** store障害中に確定済みBusiness Dataを削除・取消・巻き戻ししない（`SEC-ERR-004`）。Stripe / ZeptoMail webhookが `503` で拒否された場合の再送受信と、その後のreconciliationは既存の `REL-WHK-*` に従い、rate limit store障害を理由に新しいBusiness retryを追加しない。

**REL-SEC-007:** rate limit store障害は `SECURITY_FAILURE` として分類し、store回復後に元Operationを最初からcurrent authorizationで再評価する（`REL-SEC-001`）。

---

# Part XVII — Graceful Degradation

## 59. Dependency Degraded Behavior

| Dependency outage | 利用可能 | 停止 / fail closed |
|---|---|---|
| Neon Auth | 公開情報read。既にBrowserへ表示済み非secret static UI | protected owner read / purchase / Admin / Staff mutation |
| Business Database |静的公開asset / error page | Order / purchase / status authority / Check-in / Refund / Handoff / Admin mutation |
| Stripe | existing confirmed Business Database read、Ticket display/check-inはDB/QR条件が成立する限り可 | new Checkout、payment-dependent cancel確定、new Refund |
| ZeptoMail | Purchase / Reservation / Ticket / Refund本体は継続 | Email sendのみqueue / failed stateへ |
| QR key | QRを必要としないowner order/history read | QR display、QR scan、QR rotation / migration |
| reconciliation worker | foreground safe operationは継続 | stuck自動修復。既存stateは保持しmanual reviewへ |

**REL-GEN-009:** DB unavailable時、Browser / React SPA cacheを購入、Check-in、Refund、Role、InventoryのAuthorityにしない。

**REL-GEN-010:** ZeptoMail障害を理由に確定済みBusiness Transactionをrollbackしない。

---

# Part XVIII — Reliability Outcome → UX Boundary

## 60. Canonical UX Classification

HTTP status / error envelope自体は`SPEC-110`を変更しない。Backend reliability resultをUIへ次の意味で渡す。

| UX class | 意味 | User / Operator action |
|---|---|---|
| `retry_now` | temporaryでsame Cause retryが安全 | same Idempotency-Keyで再試行 |
| `retry_later` | provider / dependency一時障害 | current state保持、時間を置く |
| `reload_current_state` | commit / response loss可能性 | status/detail再取得 |
| `already_completed` | prior requestが既にcommit | existing result表示 |
| `conflict` | concurrent winnerが存在 | current state表示、新side effect禁止 |
| `pending` |正常な外部結果待ち | status read |
| `result_unknown` |Provider / commit結果未確定 | blind retry禁止 |
| `consistency_review_required` |自動解決危険 | Admin review |
| `manual_recovery_required` | automatic budget / safe window exhausted | Runbook実行 |
| `permanent_failure` |原因修復なしでは再試行不可 |修正 / 新Business Attempt |

**REL-UX-001:** `result_unknown`をsuccess toast / failed badgeへ変換しない。

**REL-UX-002:** `already_completed`はduplicate side effectを新規実行せず、current authoritative resultを表示する。

**REL-UX-003:** Security failureのdetailへSecret、raw QR、full Email、SQL / provider raw bodyを出さない。

---

# Part XIX — Recovery Success / Failure Criteria

## 61. Success Criteria

Recoveryは少なくとも次を満たした場合だけ成功とする。

1. current authorization / security controlが成立
2. authoritative Provider / Business Database stateが取得済み
3.同じBusiness Causeへ収束
4. duplicate Provider side effectなし
5.上流Domain State transitionだけを使用
6. DB unique / exclusion / conditional update invariant成立
7.必要なcurrent stateをpost-recoveryで再read
8. unresolved Consistency Reviewがある場合はresolution condition成立後のみresolve

## 62. Failure Criteria

次のいずれかでautomatic recoveryを終了する。

- max automatic attempts exhausted
- max elapsed time exhausted
- Provider safe window到達前の保守的cutoff
- Security controlを安全に評価不能
- current stateがCase snapshotと異なりprecondition不成立
- duplicate side effect可能性を排除不能
- authority同士が矛盾
-上流で禁止されたstate transitionが必要
- required Secret / key materialが欠損

**REL-REC-014:** automatic recovery failure後もsource dataを削除せず、必要なCaseを作成してmanual boundaryへ移す。

---

# Part XX — Observability Handoff to SPEC-160

## 63. SPEC-160が観測可能でなければならない意味

SPEC-160は少なくとも次のReliability semanticを観測可能にする。

- failure class (`TEMPORARY`, `UNKNOWN`, `CONSISTENCY`, `SECURITY`等)
- retry scheduled / attempted / exhausted
- DB `40001` / `40P01` / `55P03` retry exhaustion
- pool acquire / statement / lock timeout
- Provider call timeout / result unknown
- Checkout Attempt unknown / recovered / reviewへ移行
- Payment Confirmation recovery成功 /失敗
- Refund result unknown / reconciled / review
- verified Webhook duplicate / retryable / review
- Check-in response loss後existing result convergence
- Karaoke expired Hold cleanup / payment-uncertain Hold
- Goods allocation / counter inconsistency
- Notification missing generation repair
- Email claim expiry / worker repeated crash
- ZeptoMail Unknown Resultの照合（再送しない）/ 22h照合期限
- Consistency Review created / resolved / stale / recurrence
- manual recovery開始 /成功 /失敗
- Security Fail Closedによるoperation停止

ただしlog schema、metric名、label、alert rule、retention、Audit Event schema、correlation field taxonomyは`SPEC-160`がCanonical Ownerである。

**REL-REC-015:** SPEC-160の観測要件を満たすためにSecret、raw QR、Password、token、full Email、不要なPIIをlogへ追加してはならない。

---

# Part XXI — Traceability

## 64. System Invariant Traceability

| Invariant | Reliability protection |
|---|---|
| `INV-010-01` Purchase情報を失わない | Order先行永続化、commit unknown照合、Review保持 |
| `INV-010-02` Order二重確定禁止 | Business Cause、Order lock、confirmation retry |
| `INV-010-03` Ticket二重発行禁止 | issuance unique、confirmed effect completeness review |
| `INV-010-04` Karaoke二重販売禁止 | Hold/Slot lock、unknown payment時release禁止、no resale |
| `INV-010-05` QR二重利用禁止 | Ticket consume-once、response loss convergence |
| `INV-010-06` Email failureでRollback禁止 | Notification-only retry |
| `INV-010-07` Payment / entitlement部分確定禁止 | atomic Business Confirmation、Review boundary |
| `INV-010-08` Server-side ownership / role | Auth Fail Closed、current role re-evaluation |
| `INV-010-09` Client amount非Authority | recoveryでもOrder snapshot / provider exact compare |
| `INV-010-10` external retry耐性 | Provider key、Webhook dedupe、retry budget |

## 65. Upstream Rule Trace

| Reliability group | Primary upstream trace |
|---|---|
| `REL-AUTH-*` | `FR-AUTH-*`, relevant `FR-ADM-*`,`FR-STF-*`, `AR-*`, `SEC-AUTH-*`,`SEC-AZ-*` |
| `REL-PAY-*` | Payment / Ticket / Karaoke / Goods `FR-*`, `BR-ORD-*`, relevant `DI-030-*`, `PAY-CHK-*`,`PAY-WHK-*`,`PAY-CFM-*`,`PAY-FLR-*`,`API-ORD-*`,`DB-PAY-*` |
| `REL-RFD-*` | `FR-ADM-*`,`FR-XFN-*`, `PAY-RFD-*`, `API-ADM-PAY-001`, `DB-PAY-006〜007` |
| `REL-TQR-*` | Ticket / Staff `FR-*`, `BR-CHK-*`, `TQR-*`, `API-*CHECKIN*`, `DB-TQR-*`, `SEC-QR-*` |
| `REL-KRK-*` | `FR-KRK-*`, `BR-KRK-*`, `KRK-*`, `API-ADM-KRK-*`, `DB-KRK-*` |
| `REL-GDS-*` | `FR-GDS-*`,`FR-STF-*`,`FR-ADM-*`, `BR-GDS-*`, Goods API/DB rules |
| `REL-EML-*` | `FR-EML-*`, `BR-NTF-*`, `EML-*`, `API-ADM-EML-*`, email support tables, `SEC-EML-*` |
| `REL-WHK-*` | `PAY-WHK-*`, ZeptoMail webhook `EML-*`, `API-WHK-*`, `SEC-PAY-*`,`SEC-EML-*` |
| `REL-REC-*` | `BR-ORD-010`, relevant `DI-030-*`, `DB-XFN-002〜004`, `API-REC-001`, `PG-ADM-022〜023`, `ADM-REC-*` |
| `REL-ADM-*` | `AR-ROLE-014`, `PG-ADM-*`, `ADM-*`, `OPS-*`, existing explicit recovery endpoints |
| `REL-SEC-*` | `SEC-ERR-004〜006`, `SEC-KEY-*`, `SEC-ABU-*`, `SEC-PAY-*`, `SEC-QR-*` |

---

# Part XXII — Reliability Acceptance Criteria

## 66. Acceptance Criteria

実装は少なくとも以下を満たさなければならない。

1. Failure class 7種類をDomain Stateと混同しない。
2. Auth remote call 3秒、DB acquire 2秒、normal statement 5秒、lock 1秒、Stripe 10秒等のsystem-side deadlineが実装される。
3. `40001` / `40P01` / `55P03`を本書回数 / backoffで同Business Cause retryする。
4. constraint violationをblind retryしない。
5. DB commit acknowledgement loss時にnew Business Causeを作らない。
6. Stripe Checkout unknownでsame Attempt / same keyを維持する。
7. unknownのまま別Checkout Sessionを発行しない。
8. Active Checkoutが最大1件へ収束する。
9. Browser success redirectだけでOrderをconfirmしない。
10. verified Webhook duplicateでBusiness effectを再実行しない。
11. Payment paid + internal failureでEntitlementを推測生成しない。
12. Refund unknownで2件目Refundを発行しない。
13. Refund financial successとDomain cancellation failureを分離する。
14. QR初回parallel provisionでActive Tokenが最大1件になる。
15. QR display response lossで自動rotationしない。
16. QR rotation response lossで2回目rotationを自動実行しない。
17. QR key missing時にplaintext fallbackしない。
18. Check-in commit後response lossはexisting Check-inへ収束する。
19. Entry / Karaoke Check-inを2回成立させない。
20. Karaoke Hold expiry workerが1分cadenceで動作し、payment uncertainty時はreleaseしない。
21. late paidでreused Slotを奪い返さない。
22. canceled ReservationのSlotを`AVAILABLE`へ戻さない。
23. Goods retryで在庫を二重減算 / 二重回復しない。
24. Handoff response lossで2回目completionを作らない。
25. Email worker cadence 15秒、claim lease 120秒、expiry sweep 30秒を実装する。
26. ZeptoMailのrate limit応答とUnknown Resultを別policyに分類する。
27. ZeptoMail timeout / 5xxで新Provider Correlation Keyを発行せず、再送しない。
28. ZeptoMail Unknown Resultを22時間でautomatic停止し、blind resendせずReviewへ送る。
29. Notification retryで元Business Transactionを再実行しない。
30. missing Notification Requestを5分cadenceでdeterministicに補完できる。
31. `SENT` Notificationをblind resendしない。
32. Stripe / ZeptoMail webhook signature invalidをretryable Business failureにしない。
33. Security Fail ClosedをAvailability都合でskipしない。
34. cached Administrator RoleをAuth / DB outage fallbackにしない。
35. rate limiter failureをunlimitedへ切り替えない。
36. Business Database unavailable時にClient cacheをAuthorityにしない。
37. Consistency Review `dedupe_key`で同incident Caseを重複作成しない。
38. Review detailsにSecret / raw QR / full Email / provider raw bodyを保存しない。
39. Case resolution前にpost-recovery authority / invariantを再検証する。
40. `recovery.exception.execute`がgeneric SQL / state editorを提供しない。
41. rate limit storeのtimeout / 接続不能 / 実行エラー / メモリ上限で `503 TEMPORARY_UNAVAILABLE` とし、再試行せず、unlimited / process-local counterへ切り替えない。短絡中も同じ結果を返す。
42. last Administrator emergency recoveryが通常Role Assignment APIと分離される。
43. `UCR-130-001〜004/006` および `UCR-150-001〜002` はCanonical化済みとして扱い、`UCR-130-005` のみ未反映として扱う。
44. automatic repair対象とdetection-only対象が§42のmatrixどおり分離される。
45. confirmed Order entitlement mismatchをoutside-transactionでblind repairしない。
46. retry storm防止としてnested automatic retryが最大1層になる。
47. Client `request_id`をIdempotency Authorityにしない。
48. manual recoveryはcurrent stateを再読込してpreconditionを再評価する。
49. Recovery failureでも既存確定historyを削除しない。
50. SPEC-160が観測可能なReliability semanticをemit可能にするがlog / audit schemaを本書で固定しない。
51. `INV-010-01〜10`、関連`FR-*`、`BR-*`、`DI-030-*`、`AR-*`、`PAY-*`、`TQR-*`、`KRK-*`、`DB-*`、`API-*`、`EML-*`、`ADM-*` / `STF-*` / `OPS-*`、`SEC-*`へ追跡できる。
52. Manual Recovery Runbookは §46〜§48 / §53 / §55 / §56 のcanonical operation（`API-ADM-REC-003〜007`, `API-ADM-GDS-005`, `API-ADM-EML-004〜005`, `API-ADM-TQR-001`, `API-ADM-KRK-007`, `API-ADM-PAY-001`）だけを使用し、new route / state / retry / capability / lock / generic commandを追加しない。
53. Profile再select 0件を観測したtransactionでは、`API-AUTH-003` はProfileを作らず、Caseをcommitしてから409を返す（`REL-AUTH-009`）。同じincidentでCaseを増やさず（0件の観測と既存Caseのresolveが競合した場合を含む）、resolve後の再発は新Caseになる（`REL-REC-016`）。`REL-REC-017` の収束条件でだけresolveする。
54. Stripe Checkout `UNKNOWN` のsame-key自動再試行は、§11 の行と `REL-RTY-002` のfull jitterで間隔を決め、固定のeligible pointを使わない。初回を含め最大5 provider invocation、各callのdeadlineは10秒と全体30秒の残りの短い方とし、最初のprovider callの開始から30秒以降に新しいcallを始めない（§21.1、`UCR-150-005`）。
55. statement timeout（SQLSTATE `57014`）を自動retryしない。明示的なtransactionで `COMMIT` より前の文の `57014` は `TEMPORARY_FAILURE` として `ROLLBACK` し、`COMMIT` への `57014` は `UNKNOWN_RESULT` として新しいBusiness Causeを作らない。Operationを完了できない場合のAPI応答は `503 DATABASE_TEMPORARY_FAILURE` とし、not found、sold out、empty list、conflict loserに変換しない。ただし、Operationが部分障害の応答を定める場合（`SPEC-110` §31 `API-ORD-003` の `notification_summary: null`）と、Provider向けの結果の表を持つWebhook route（`SPEC-110` §32.2。`FAILED_RETRYABLE` は `500`、Receiptを保存できない場合は `REL-WHK-003` の5xx）は、その定めを優先する（`SPEC-110` §50、`REL-DB-010`、`UCR-110-017`）。
56. 支払前のOrder終端に伴う解放は、counterを変える前に、lockの下で `held_quantity` が当該OrderのHELD数量以上であることを確かめ、不足すればOrder・Allocation・counter・Goods Order Itemを変えず、不足した対象の種類ごとにCaseを1件commitする。同じincidentの再試行は `REL-REC-019` のkeyで既存Caseへ収束し、counterを集計値で上書きせず、自動修復しない（`REL-REC-018`、`UCR-150-006`）。
57. `provider_request_started_at` は、Stripeを呼ぶためにAttemptを作る、または再利用するtransactionで記録してから最初のprovider callを行い、起点が `NULL` の `PENDING` はProviderを呼んでいないものとして、購入の継続が起点を記録して同じkeyで呼ぶ。`provider_request_started_at` から60秒を過ぎても `creation_result=PENDING` のCheckout Attemptは、購入の継続とscheduled reconciliationが同じtransactionで `UNKNOWN` に変え、新しいAttempt・新しいStripe idempotency keyを作らない。購入の継続は `UNKNOWN` のAttemptについてProviderを呼ばず、60秒を過ぎた後のProvider操作（read-only lookupとsame-key result recovery）はscheduled reconciliationだけが、§21.1 の30秒の期限を適用せず、起点から30分まで行う（§21.2）。同じkey・同じparamsのsame-key result recoveryへのStripeのparameterの拒否（`400` `invalid_request_error`）は、そのkeyの非作成の確定に使わず、Attemptを `UNKNOWN` のまま照合を続け、30分で確定しなければ `REL-PAY-005` に従う（§21.2）。60秒以内の `PENDING` は変えず、それを見た購入の継続はProviderを呼ばない。元の処理は各callの直前に起点からの30秒の期限（基準は起点を記録するtransactionの前に読んだ単調時計）を確かめ、過ぎていれば呼ばない。同じkeyの処理中を示すProviderの `409` は `UNKNOWN_RESULT` とする（`REL-PAY-013`、§21.1、`UCR-150-007`）。
58. §21.2 の照合は、same-key result recoveryが返したSessionの金額・通貨・`expires_at`・`created` の不成立、別のOrderとのSession IDの衝突（読取りと一意制約の両方）、このAttemptのPayment BindingのSessionの不一致を、起点から30分を待たずに `PAY_BINDING_INCONSISTENT` の判定不能とし、Orderの状態・Payment Deadline・Allocation / Hold・Karaokeの時間条件でbindできずlookupが `open` / `complete` の場合を `PAY_CHECKOUT_RESULT_UNRESOLVED` の判定不能とする。Providerの結果不明・一時失敗・`400` を含む拒否・lookupの失敗は30分まで判定不能とせず、30分の超過はProviderを呼ばずに `PAY_CHECKOUT_RESULT_UNRESOLVED` とする。判定不能はlockの後にAttemptが `UNKNOWN` のままであることを確かめ、同じtransactionでOrderを `PREPARED` / `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にし、Caseを `r150:<reason_code>:checkout_attempt:<attempt_public_ref>:epoch-<n>`、対象FK `checkout_attempt_id`・`order_id`、`details` は `condition`・`provider_status` だけで記録する。同じincidentの再試行は既存Caseへ収束し、`details` を更新しない。そのAttemptにunresolvedのCaseが（reasonを問わず）あれば新しいCaseを作らないので、即時の判定不能の後に30分を超えてもCaseは1件のままである（`REL-PAY-015`、`REL-REC-020`、`UCR-150-008`）。
59. §21.2 の照合は、same-key result recoveryが返したSessionを、bindの前のread-only lookupが `open` または `complete` を返した場合だけbindする（応答だけでbindしない）。`open` の結果でbindするのは、lookupを送る前に読んだ単調時計からtransaction Bのlockの取得後までの経過が §9 の15秒以下の場合だけで、超えればbindも `FAILED` もせずitemを延期する。§21.2 の照合がAttemptを `FAILED` にするのは、same-key result recoveryが返したSessionをbindせず、そのSessionのread-only lookupが `status=expired` かつ `payment_status=unpaid` を返した場合だけである。Sessionを返さない結果（`400` `invalid_request_error` を含む）とlookupの失敗では `FAILED` にせず、Sessionの非作成を確定しない。この基準は、Attemptにunresolvedの `REL-REC-020` のCaseがあるかによらず適用し、CaseとOrderを変えない。その後のOrder `REVIEW_REQUIRED` は、Payment Bindingが1行もなく、Checkout Attemptがすべて `FAILED` なら、§42 の照合がProviderを呼ばずに `PAYMENT_FAILED` へ進めて解放し（`API-ADM-REC-004` は使わない）、CaseはOrderが終端へ収束した後にだけ、Providerを呼ばずに `REL-REC-020` の `FAILED` の場合の条件で確かめて `API-ADM-REC-007` でresolveする（`REL-PAY-014`、`UCR-150-009`）。
60. `API-ORD-002` の支払可能性の終了は `REL-PAY-016` の手順で行う。最初のlookupが `open` を返した場合だけ失効を1回呼び、失効の応答で終了を確認できなければlookupを1回行う。失効とlookupを自動retryせず、失効のStripe idempotency keyを同じAttemptについて常に同じ値（`checkout-expire:<Checkout Attemptの public_ref>`）で導出し、失効の拒否・結果不明を成功Payment・終了・失敗の根拠にせず、`status=expired` かつ `payment_status=unpaid` の確認がない限りAllocation / Holdを解放しない。
61. Business Confirmation transactionは、lockの取得の後、状態を変える前に、OrderのPurpose、Order totalとOrder Itemの合計、Payment Bindingの金額・通貨、`HELD` Allocationの数量、Offeringの `held_quantity`、Payment BindingのPaymentIntent・Chargeの値を確かめ、成り立たなければ確定せず、同じtransactionでOrderを `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にし、Caseを `r150:PAY_CONFIRMATION_INCONSISTENT:order:<order_public_ref>:epoch-<n>`、対象FK `order_id`・`payment_binding_id`、`details` は `condition` だけで記録し、Webhookから呼ばれた場合はReceiptを `REVIEW_REQUIRED` にする。Allocation・counter・権利・Notification Request・Payment Bindingは変えない。同じincidentの再試行は経路によらず既存Caseへ収束し、一意制約の競合でtransactionを中止せずReceiptの記録を続け、`details` を更新しない。`API-ADM-REC-004` はCaseとTransport Idempotencyの記録を同じtransactionでcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED` を返す（`REL-PAY-017`、`REL-REC-021`、`UCR-150-011`）。
62. `checkout.session.completed` のWebhookは、取り直したSessionが `complete`・`paid` でないか、`API-WHK-001` のrequestで判定を始める時点でsoft budgetを過ぎている場合はReceiptを `FAILED_RETRYABLE` にし、Payment Bindingの非active、Sessionの `mode`・金額・通貨・correlationの不一致では確定のtransactionを呼ばずに、Order `FOR UPDATE` の後のStateで、`AWAITING_PAYMENT`・`PREPARED` なら `REVIEW_REQUIRED` にし（他は変えない）、`REL-REC-021` のkeyと `details` `{"condition": ...}` のCaseとReceipt `REVIEW_REQUIRED`（200）を同じtransactionでcommitする。確定のtransactionが `PREPARED` を読んだ場合は `condition` `ORDER_PREPARED` で同じとし、終端のOrderでは、Orderと成功PaymentのcorrelationをPayment Bindingに書かず、`r150:PAY_LATE_SUCCESS_RESOURCE_REUSED:order:<order_public_ref>:epoch-<n>`、対象FK `order_id`・`payment_binding_id`、`details` `{}` のCaseとReceipt `REVIEW_REQUIRED` を記録する。`checkout.session.expired` は、`AWAITING_PAYMENT` でlookupが `expired`・`unpaid` なら `EXPIRED` と解放とReceipt `PROCESSED`（counterが不足すればCaseとReceipt `REVIEW_REQUIRED`）、`complete`・`paid` なら `condition` `EXPIRED_EVENT_SESSION_PAID` のReview、それ以外と、`API-WHK-001` のrequestでlookupの後に業務のtransactionを始める時点でsoft budgetを過ぎている場合は `FAILED_RETRYABLE` とし、`PREPARED` は `ORDER_PREPARED` のReview、`REVIEW_REQUIRED`・`CONFIRMED`・終端・非activeのBindingは `IGNORED` とする。Payment Bindingへ解決できないSessionのEventは、Stripeを照会せず、Caseを作らず、`completed` はReceiptを `REVIEW_REQUIRED`、`expired` は `IGNORED` にする（その後にbindされたSessionのOrderは §42 の照合が失効させる）。表の確認の後にPayment Bindingが非activeになった場合は、確定のtransactionがOrderのStateによらず何も変えずに戻り、Receiptを `FAILED_RETRYABLE` にする。Orderが `CONFIRMED` でも未支払側の終端でも、Orderを `CONFIRMED` にしたBinding以外（終端では全Binding）のPayment BindingのSessionが `status=expired` かつ `payment_status=unpaid` でない場合（支払が成功している、`open` などで支払が今後成立しうる、または照会できずに確かめられない場合）、`REL-REC-021` のCaseはresolveしない。未支払側の終端のOrderの確定の根拠のSessionも同じ基準で確かめる。`expired` でlookupが `complete`・`paid` の後にOrderが終端になっていれば `REL-REC-022` のCaseとReceipt `REVIEW_REQUIRED` にする。同じincidentの再試行は既存Caseへ収束し、Receiptの条件付き更新が0行ならOrder・Caseを含めて何も残らない（`REL-PAY-017`、`REL-PAY-018`、`REL-PAY-019`、`REL-WHK-010`、`REL-REC-021`、`REL-REC-022`、`UCR-150-012`）。
63. Entry Ticketの、読取りを許可したkey versionのActive QR Tokenを復元できない場合に、新しいTokenを発行せず、同じTicketの再試行と同時実行で `REL-REC-023` のCaseが1件に収束し、許可していないkey versionではCaseを作らず、Caseの記録の途中で復元できるTokenへrotationされた場合はCaseを残さない。
64. Refund Recordに対応しない `refund.created`・`refund.updated`・`refund.failed` のWebhookは、Stripeを照会せず、Order・Refund Record・Payment Binding・権利・Caseを変えずに、Receiptを `REVIEW_REQUIRED`（200）にし、`webhook.stripe.correlation_failed` を出す。

---

# Part XXIII — Upstream Change Requests

## 67. 上流仕様変更要求

### UCR-150-001

- **Status:** `INCORPORATED`（`SPEC-110 v1.1.0`）
- 対象: `SPEC-110 API Specification`
- **Canonical evidence:** `API-ADM-REC-003`（Checkout Attempt result reconcile、§46）、`API-ADM-REC-004`（Payment Confirmation reconcile、§47）、`API-ADM-REC-005`（Refund result reconcile、§48）、`API-ADM-REC-006`（Notification unknown result reconcile、§53）、`API-ADM-REC-007`（Consistency Review post-verification resolve、§55）。全て `recovery.exception.execute`、operation-specific precondition、same Business Cause / Provider key、generic state input / arbitrary SQLなし、result unknownをsuccessにせず、raw provider bodyをresponseへ返さない。
- **本書側反映:** §3.1、§46〜§48、§53、§55、Acceptance 52。

### UCR-150-002

- **Status:** `INCORPORATED`（`SPEC-130` 側wiringは `SPEC-130 §41.5` / §43.8 / §56.1 で定義）
- 対象: `SPEC-130 Admin / Staff Specification`
- **Canonical evidence:** `SPEC-110 v1.1.0 §48.5` の `API-ADM-REC-003〜007` を `PG-ADM-023` およびOrder / Notification / Consistency viewへ、visibility / required capability / current-state precondition / confirmation / submitting / success / conflict / unknown・temporary failure / reload contract付きで接続する。generic recovery buttonは追加しない。
- **境界:** 本書はUI / route / schemaを定義せず、`SPEC-130` のwiring contractを参照するだけである。

### UCR-150-003

- **Status:** `INCORPORATED`（`SPEC-150 v2.1.0`）
- 対象: `SPEC-150`（§14 `REL-DB-001`、§16 `REL-DB-011`、§11）
- 改訂前の仕様: `REL-DB-001` はautomatic transaction retry対象SQLSTATEを`40001`と`40P01`のみとする一方、`REL-DB-011` と §9 はlock timeoutにも最大4回のretryを要求していた。lock timeoutのSQLSTATEは未記載で、§11にはbackoff・最大経過時間の定義がなかった。
- 決定: lock timeoutのSQLSTATEを`55P03`とし、`REL-DB-001`の許可リストへ追加する。§11に`55P03`の行（初期50ms、倍率2、最大400ms、full jitter、4 transaction attempts total、最大経過5秒、枯渇時`503`）を追加する。`REL-DB-011`は同じ内容を参照する。
- 理由: `REL-DB-011` と §9 は意図的な要求であり、SPEC-160のmetric `r39x_db_transaction_retries_total` もlock timeout起因のretryを前提とする。`55P03`は待機中のSQL文を中断するが、明示的なtransactionはロールバック完了せず失敗状態のまま残る。失敗したtransactionを明示的に`ROLLBACK`したうえで、同じBusiness Causeを用いて新しいtransactionで再実行するため、`40001` / `40P01` と同じくBusiness Cause、normalized input、authorization principalを維持して再実行できる（`REL-DB-003`）。`lock_timeout`は各ロック取得に適用される。
- **本書側反映:** §3、§9、§11、`REL-DB-001`、`REL-DB-010`、`REL-DB-011`、`REL-PAY-010`、§63、Acceptance 3。
- **他仕様書への反映:** `SPEC-100` §46、`SPEC-110` §50 / Acceptance 24、`SPEC-120` §42、`SPEC-160` §23 `OBS-DB-003`、`SPEC-170` §24 / §49 / §77、`SPEC-190` `DEV-DB-007`。
- **残作業:** なし。`FOR UPDATE SKIP LOCKED`（Email claim）は行ロックの競合をskipするが、`ROW SHARE`等のテーブルロックの待機は`lock_timeout`の対象であり、DDLとの競合などで`55P03`が返りうる。その場合は`REL-DB-011`のtransaction retry対象とする。`NOWAIT`は仕様上使用しない。

### UCR-150-005

- **Status:** `INCORPORATED`（`SPEC-150 v2.4.0`。プロジェクト所有者の決定、2026-11-29。`SPEC-000` §8）
- 対象: `SPEC-150`（§21.1、Acceptance 54。§11 との整合）
- 改訂前の仕様: §11 の「Stripe Checkout creation, explicit temporary / same-key recovery」行は初期500ms、倍率2、最大5s、full jitter、初回 + 同じkey 4回、最大経過30秒と定めていた。一方 §21.1 は `provider_request_started_at` を起点とする固定のeligible point（+0.5s / +2s / +7s / +20s、jitterなし）を定めていた。+7s から +20s の間隔13秒は §11 の最大5sを超え、固定backoffをsafe read-only reconciliationと長時間確認phaseに限る `REL-RTY-003` にも合わなかった。同じ処理の間隔が二通りに読め、実装を一意に決められなかった。
- 要求する変更（決定）: §11 に合わせる。§21.1 の固定点を削り、間隔は §11 の行と `REL-RTY-002` の式（full jitter）で決める。初回を含め最大5 provider invocation、各callのdeadlineは §9 の10秒と全体30秒の残りの短い方、最初のprovider callの開始から30秒以降に新しいcallを始めない。`429` は `REL-RTY-008` に従う。30秒時点で安全に確定しない場合にOrderが `PREPARED` を保持しscheduled reconciliationへ移すことは変えない。
- 理由: §11 はretry policyの一覧で、他のProvider write（Refund等）も同じ式で間隔を決めている。full jitterは同じ障害で失敗した複数のAttemptの再試行が同時に集中することを避け、§12 のretry storm防止に合う。固定点は `REL-RTY-003` が許す用途に当たらない。回数（5 invocation）と全体30秒は両節で一致しており、変えない。
- 変更しない場合の影響: 実装者が §11 と §21.1 のどちらかを推測で選び、testの期待値（間隔、jitterの有無）が実装ごとに異なる。固定点を選ぶと、最大5sを超える待機とjitterなしの同時再試行が生じる。
- 影響を受ける可能性がある仕様書: `SPEC-170`（§49 は §11 の行を写しており、本文の変更は不要）、`SPEC-100`（`provider_request_started_at` の列定義は変えない。変更不要）、`SPEC-070` / `SPEC-110`（Checkout Attempt、idempotency key、API契約は変えない。変更不要）、`SPEC-160`（same-key Checkout create retryの観測項目は変えない。変更不要）。
- **本書側反映:** §21.1、Acceptance 54。§11、`REL-RTY-002`、`REL-RTY-003`、`REL-RTY-008`、§21.2 は変更しない。
- **残作業:** なし。新しいstate、Operation、Capability、error code、列は追加していない。

### UCR-150-006

- **Status:** `INCORPORATED`（`SPEC-150 v2.6.0`、`SPEC-110 v2.19.0`、`SPEC-100 v2.8.0`。プロジェクト所有者の決定、2026-12-02。`SPEC-000` §8）。Pull Request #133 のレビューを受けて、`REL-REC-019` に、収束した再試行で `details` を更新しないことと、調査・post-verificationがOrderの全対象を確かめることを加えた（`REL-REC-008`・`REL-REC-010` の適用。振る舞いを加えない）
- 対象: `SPEC-150`（§35 `REL-GDS-004`、§43、§44 `REL-REC-018`・`REL-REC-019`、Acceptance 56）、`SPEC-110`（§30 `API-ORD-002`、§48.3.8）、`SPEC-100`（§19、§40、§43、§48）
- 改訂前の仕様: `REL-DB-002` は `23514` をblind retryせず、constraint名とcurrent stateを読み直して分類することを求め、`REL-GDS-004` はcounterとAllocation集計の不一致をConsistency Reviewとすることを求めていた。一方、支払前のOrder終端に伴う解放（`SPEC-100` §19・§40・§48）で、counterの `held_quantity` が当該OrderのHELD数量より少なく、`CHECK (held_quantity >= 0)` が発火する場合に、だれが・いつ・どのtransactionで読み直し、どのCaseを起票し、Orderと応答をどうするかが定まっていなかった。§43にはEntry Ticket Offeringのcounterを表すreasonがなく、`REL-REC-007` の `primary_entity_type` と `cause_discriminator` は `AUTH_PROFILE_RELATION_INCONSISTENT` 以外で決まっていなかった（`UCR-150-004` の予約）。Case表（`SPEC-100` §43）はOffering / Goodsを指す列を持たない。
- 要求する変更（決定）: 解放のtransactionで、Offering / Inventoryのrowをlockした後、counterを下げる前に、各対象の `held_quantity` が当該OrderのHELD数量以上であることを確かめる。不足すればOrder・Allocation・counter・Goods Order Itemを変えず、不足した対象の種類ごとにCaseを1件、同じtransactionでcommitしてから結果を返す（`REL-REC-018`）。reasonはEntryに `ENT_OFFERING_COUNTER_INCONSISTENT` を新設し、Goodsは既存の `GDS_INVENTORY_COUNTER_INCONSISTENT` を使う。`dedupe_key` は `r150:<reason_code>:order:<order_public_ref>:epoch-<n>`、対象FKは `order_id`、`details` は不足した対象のPublic Referenceだけとする（`REL-REC-019`）。`API-ORD-002` は `409 CONSISTENCY_REVIEW_REQUIRED` を返し、Transport Idempotencyの記録を書かない。reconciliationはそのitemを失敗として扱い、自動修復しない。
- 範囲外として残す事項: (1) held counterの不足を直すRecovery操作は、どの仕様にもない（§56は `API-ADM-GDS-005` のcapacityの調整だけを許し、held / committed counterの直接編集を禁じる。Entry Ticket Offeringには同種のRunbookがない）。本UCRのCaseはresolveできないままunresolvedで残り、`SPEC-160` `OBS-ALT-023` / `OBS-ALT-024` のaging alertの対象となる。直す操作は別のUCRで定める。(2) Offering / Goods全体のcounterとAllocation集計の照合（§42）のCaseとそのkeyは、`UCR-150-004` の予約のまま残す。(3) Entry側のevent・metric（Goodsの `goods.inventory_consistency.completed`、`r39x_goods_inventory_consistency_failures_total` に当たるもの）は追加しない。
- 検討した別案: (1) counterを下げるUPDATEを実行し、`23514` でrollbackした後、別のtransactionでlockを取り直して読み直す案（依頼の原案）。rollbackから読み直しまでの間に状態が変わりうるうえ、読み直して一致していた場合の扱いに根拠がないため採らなかった。lockの下で同じ条件を先に確かめれば、`REL-DB-002` の分類と同じ判断を窓なしで行える。(2) 解放のたびに対象の全HELD / COMMITTED Allocationの集計とcounterを比べ、少しでも違えば止める案。当該Orderの解放に関係しない不一致でも解放が止まり、集計の費用が毎回かかるため採らなかった（全体の照合は §42 のreconciliationが行う）。(3) Case表にEntry Ticket Offering / Goodsを指す列を足し、primary entityをOffering / Goodsとする案。schemaとrequired catalogの変更になり、Order単位のCaseなら止まっているOrderをそのまま特定できるため採らなかった。(4) reason名を `TQR_OFFERING_COUNTER_INCONSISTENT` とする案。Entry Ticket Offeringの販売はAPIで `ENT` の分類（`API-ADM-ENT-SALES-*`）に属するため採らなかった。(5) 収束した再試行で、既存Caseの `details` の `target_refs` に新たに不足した対象を足す案。Case作成時のsnapshotとする `REL-REC-008` と異なり、Case表の更新（`details` のUPDATEの権限と、同時の再試行の直列化）が新たに要る。調査とpost-verificationがOrderの全対象のcurrent stateを確かめれば（`REL-REC-010`）対象を見落とさないため採らなかった。(6) 不足した対象の集合を `dedupe_key` に含め、集合が変われば別のCaseにする案。同じOrderの同じincidentでCaseが増え、`REL-REC-013` の「同じincidentのretryで新Caseを増やさない」に反するため採らなかった。
- 理由: counterはlockの下でAllocationと同じtransactionでしか変わらないので、lockの後の確認は安定しており、不足はcounterの不整合を直接示す。Orderを変えずにCaseをcommitすれば、`REL-GDS-004` と `REL-REC-005` のとおり上書きも自動修復もせず、止まったOrderをCaseから特定できる。解放の関数自身がtransactionを持つので、Customerの取消とreconciliationが同じ扱いになる。
- 変更しない場合の影響: 解放の実装が `23514` を分類せずに500として送出し、`REL-DB-002`・`REL-GDS-004` の求めるConsistency Reviewが起票されない（Pull Request #131 のレビュー）。呼出し側ごとに起票の場所とkeyを推測することになる。
- 影響を受ける可能性がある仕様書: `SPEC-110`（`API-ORD-002` の `409 CONSISTENCY_REVIEW_REQUIRED`、§48.3.8 のreasonの一覧。同じ変更で改めた）、`SPEC-100`（§19・§40・§48の確認、§43のCaseの対象と `details`。列・CHECK・indexは変えない。同じ変更で改めた）、`SPEC-170`（`TC-API-004-003`。同じ変更で改めた）、`SPEC-160`（reasonの一覧を持たず、`consistency_review.lifecycle.changed` で観測できる。変更不要）、`SPEC-130`（Consistency Reviewの一覧はreasonを表示するだけ。変更不要）、`SPEC-180`（§22.2の権限で足りる。変更不要）。
- **本書側反映:** §35 `REL-GDS-004`、§43、§44 `REL-REC-018`・`REL-REC-019`、Acceptance 56。
- **残作業:** 実装（解放の関数の確認と結果、Caseの起票、`app_api_runtime` のCase表の `order_id`・`details` への権限、`packages/application` のreasonの一覧）は後続のPull Request（Pull Request #131）で行う。`API-ORD-002` の応答の写像はPR-L1-2e-3で行う。

### UCR-150-007

- **Status:** `INCORPORATED`（`SPEC-150 v2.7.0`、`SPEC-110 v2.20.0`、`SPEC-100 v2.9.0`、`SPEC-170 v2.13.0`。プロジェクト所有者の決定、2026-12-04。`SPEC-000` §8）
- 対象: `SPEC-150`（§21、§21.1、§21.2、§42の「Checkout Attempt `UNKNOWN`」行、Acceptance 57）、`SPEC-110`（§29 手順4）、`SPEC-100`（§20）
- Pull Request #137 のレビューを受けて: `provider_request_started_at` はnullableで、改訂前の仕様は記録の時点を定めていなかった。Attemptを作るtransactionとStripe呼出しの間でprocessが停止すると、起点が `NULL` の `PENDING` が残り、60秒の判定にもscanにも入らない。そこで、Stripeを呼ぶためにAttemptを作る、または再利用するtransactionで起点を記録して最初のcallより前にcommitすること、既にある起点を上書きしないこと、起点が `NULL` の `PENDING` はProviderを呼んでいないものとして購入の継続が起点を記録して同じkeyで呼ぶこと、継続されないOrderは §42 のOrder `PREPARED`（no-provider-call）として扱うことを加えた（`REL-PAY-013`、§21.1）。新しいstate・列は加えていない
- Pull Request #137 の3回目のレビューを受けて: 起点を記録して最初の要求がStripeを呼んでいる間に、同じOrderの購入の継続が別に来ると、60秒以内の `PENDING` は `UNKNOWN` に変わらないため、後の要求も同じkeyでProviderを呼べた。そこで、起点が記録済みで60秒以内の `PENDING` はprovider callの途中として扱い、購入の継続はProviderを呼ばずAttemptを変えないこと、同じOrderの要求をOrderのrow lockで直列化することを加えた（`REL-PAY-013`、Acceptance 57、`SPEC-110` §29 手順4、`SPEC-100` §48）。応答は既存の `424 STRIPE_TEMPORARY_FAILURE` とし、新しいerror code・state・列は加えていない
- Pull Request #137 の4回目のレビューを受けて: 60秒は元の処理の停止を保証しない。起点のcommitの直後にprocessが長く停止し、60秒を過ぎて回復が同じkeyで呼び始めた後に再開すると、元の処理の手順6も呼べた。そこで、初回を含む各callの直前に起点からの30秒の期限を確かめること、その基準を起点を記録するtransactionの前に読んだprocessの単調時計とすること（時計のずれとcommitまでの遅延を含めて起点より前に倒す）、期限を過ぎたら呼ばずAttemptを変えないことを §21.1 に加えた。回復は60秒を過ぎた後だけ呼ぶので時間で分かれる。確認と送信の間の停止で重なった場合は、同じkeyによりSessionは高々1つで、処理中の `409` は `UNKNOWN_RESULT` とする（`REL-EML-008` と同じ分類）。新しいstate・列・lockは加えていない
- Pull Request #137 の5回目のレビューを受けて: §21.1 の30秒の期限が、60秒を過ぎた `PENDING` を `UNKNOWN` に変えた後の同じkeyの回復まで禁じるように読めた。そこで、§21.1 の自動再試行と30秒の期限は元の処理だけのものとし、購入の継続は `UNKNOWN` のAttemptについてProviderを呼ばず（`424`）、60秒を過ぎた後のProvider操作はscheduled reconciliationだけが30秒の期限を適用せずに起点から30分まで行うと書き分けた（§21.1、§21.2、`REL-PAY-013`、Acceptance 57、`SPEC-110` §29 手順4）。購入の継続と回復が同じkeyで並んで呼ぶこともなくなる
- Pull Request #137 の6回目のレビューを受けて: 起点の記録の後、最初のcallの前に停止したAttemptを60秒を過ぎた後に同じparamsで回復すると、`expires_at` が作成時点から30分未満になり、Stripeのminimum expiry制約で拒否されうる。当初は、同じkey・同じparamsへのparameterの拒否（`400` `invalid_request_error`）をそのkeyの非作成の確定として扱い、Attemptを `FAILED` にして新しいAttemptを許す手順とした。続く7回目のレビューで、Stripeの公開の契約は保存済みの結果が検証より先に返ることを保証しておらず、以前の呼出しで作られたSessionがあっても拒否されうるため、同じOrderに支払可能なSessionが2つ残るおそれがあると指摘された。そこで、この拒否を非作成の確定に使わず、Attemptを `UNKNOWN` のまま起点から30分まで照合を続け、確定しなければ「判定不能」と `REL-PAY-005`（Order `REVIEW_REQUIRED`、Consistency Review）に従う手順に改めた（§21.2、Acceptance 57、`SPEC-070` §11）。この拒否を非作成の確定に使うには、Stripeの権威ある契約か実機の検証で安全性を確かめてUCRで改める。新しいstate・列は加えていない
- 改訂前の仕様: scheduled reconciliationは `creation_result=UNKNOWN` のAttemptだけを1分ごとにscanしていた。provider callの途中でprocessが停止したAttemptの扱いを定めていなかった。
- 要求する変更（決定）: `provider_request_started_at` から60秒を過ぎても `creation_result=PENDING` のAttemptは、結果不明（`UNKNOWN_RESULT`）として扱う。購入の継続（`SPEC-110` §29 手順4）とscheduled reconciliationは、そのAttemptを同じtransactionで `UNKNOWN` に変えてから既存の `UNKNOWN` の規則に従う。新しいAttempt・新しいkeyを作らない（`REL-PAY-013`）。
- 理由: 同じkeyの再送（§21.1）の間、AttemptはDBに書かれず `PENDING` のままである。その途中のprocessの停止や、結果を保存するtransactionの失敗（DB障害で `UNKNOWN` も記録できない場合を含む）で、`PENDING` のまま残るAttemptを拾う規則がなく、Orderが取消もCheckoutの再開もできないまま止まる（`SPEC-110` `API-ORD-002` は `PENDING` を `424` とする）。60秒は、同じkeyの再送の全体30秒、最後のcallのdeadline 10秒、結果を保存するtransactionまでの余裕の合計であり、実行中の要求の `PENDING` を変えない。`UNKNOWN` に変えた後に元の要求が結果を保存しに来ても、`UNKNOWN` からのBindingは既存の規則で許される。
- 検討した別案: (1) scheduled reconciliationだけが古い `PENDING` もscanする案。購入の継続で同じAttemptを見た要求が、reconciliationまで結果不明を返せないため採らなかった。(2) Stripeを呼ぶ前にAttemptを `UNKNOWN` にする案。実行中の要求と回復の要求が同じAttemptを同時に再送しうるうえ、retryの層が2つになりうる（`REL-RTY-006`）ため採らなかった。
- 変更しない場合の影響: 実装者が閾値と変換の場所を推測する。`PENDING` が永久に残り、Allocation / Holdが `HELD` / `ACTIVE` のまま解放されない。
- 影響を受ける可能性がある仕様書: `SPEC-100`（§20。列・CHECKは変えない。変更不要）、`SPEC-110`（§29 手順4。同じ変更で改めた。§30 `API-ORD-002` の表は変更不要）、`SPEC-160`（`PENDING` から `UNKNOWN` への変更は §22 の `reliability.unknown_result.opened`（`UNKNOWN_RESULT` begins）に当たる。event・metricは変えない。変更不要）、`SPEC-170`（§50・§51のTest。同じ変更で改めた）。
- **本書側反映:** §21 `REL-PAY-013`、§21.1、§21.2、§42、Acceptance 57。
- **残作業:** 実装（購入の継続での変換はPR-L1-3b、scheduled reconciliationでの変換はPR-L1-3d）は後続のPull Requestで行う。

### UCR-150-008

- **Status:** `INCORPORATED`（`SPEC-150 v2.9.0`、`SPEC-100 v2.12.0`、`SPEC-170 v2.17.0`。プロジェクト所有者の決定、2026-12-17。reasonの範囲・`condition` の値・Review後のscanは2026-12-18、scanから除けるのを起点から30分の後に限ったのは2026-12-21。`SPEC-000` §8）
- 対象: `SPEC-150`（§21.2 `REL-PAY-015`、§42の「Checkout Attempt `UNKNOWN`」行、§43、§44 `REL-REC-020`、Acceptance 58）、`SPEC-100`（§43）
- 改訂前の仕様: §21.2 は、Checkout Attemptの結果が判定不能ならOrderを `REVIEW_REQUIRED`（可能なら）にし、Consistency Reviewを作成すると定め、`REL-PAY-005` は30分の超過で同じ扱いを求めていた。§43 は `PAY_CHECKOUT_RESULT_UNRESOLVED` と `PAY_BINDING_INCONSISTENT` を定めるが、どの状況でどちらを使うかを定めていなかった。§44 の `REL-REC-007` の具体化は `REL-REC-016` と `REL-REC-019` だけで、CheckoutのCaseの `primary_entity_type`、`primary_public_ref`、`cause_discriminator`、対象FK、`details` が決まっていなかった。30分より前に判定不能としてよいかも定めていなかった。
- 要求する変更（決定）: (1) 同じkeyで照合を繰り返しても結果が変わらない不整合は、30分を待たずに判定不能とする。transaction Bの金額・通貨・`expires_at`・`created` の不成立、別のOrderとのSession IDの衝突、このAttemptのPayment BindingのSessionの不一致は `PAY_BINDING_INCONSISTENT`、Orderの状態・Payment Deadline・Allocation / Hold・Karaokeの時間条件でbindできずSessionが `open` / `complete` の場合は `PAY_CHECKOUT_RESULT_UNRESOLVED` とする。Providerの結果不明・一時失敗・`400`、lookupの失敗は30分まで判定不能としない。30分の超過は `PAY_CHECKOUT_RESULT_UNRESOLVED` とする（`REL-PAY-015`）。(2) `dedupe_key` は `r150:<reason_code>:checkout_attempt:<attempt_public_ref>:epoch-<n>` とし、`<n>` は同じreason・同じAttemptのresolved Caseの件数 + 1をOrder → Attemptのrow lockの下で数える。(3) 対象FKは `checkout_attempt_id` と `order_id`。(4) `details` は有限の列挙の `condition` と `provider_status` だけとし、Session ID・URL・金額を入れない。(5) 同じkeyへ収束した再試行では `details` を更新しない（`REL-REC-020`）。(6) Review後の `UNKNOWN` のAttemptのうち起点から30分を過ぎたものを、1分ごとのscanから除くことを、判定の権威ではないフィルタとして許す（30分以内に除くと `REL-PAY-014` の `FAILED` へ収束できず、CaseとOrderが残るため、Pull Request #164 のレビューを受けて30分の後に限った）。除かない場合にCaseが増えないよう、そのAttemptにunresolvedのCaseが（reasonを問わず）あれば、判定不能でも新しいCaseを作らない（`REL-PAY-015`。2026-12-18のレビューの指摘を受けて、即時の `PAY_BINDING_INCONSISTENT` の後の30分の超過で別のreasonのCaseができる経路を閉じるために加えた。この経路はCaseの記録・収束に当たらず、lifecycle eventを出さない。同日の再レビューを受けて明記した）。
- 理由: Caseの起票の場所とkeyを実装ごとに推測すると、同じincidentの再試行でCaseが増えるか、別のincidentが同じCaseに潰れる。AttemptはCheckoutの結果の不明の単位であり、Orderには `FAILED` の後に複数のAttemptがありうるため、Attemptをprimary entityにする。Session IDの衝突や金額の不一致は、30分待っても変わらず、待つ間もOrderが `PREPARED` のまま止まる。§21.2 の「30分で収束させる」は30分より前の収束を禁じていない。`PREPARED` でも期限・資源・Karaokeの時間条件でbindできない場合は、時間がたってもbindできるようにならないため、Orderの状態の場合と同じに扱う。Review後の除外を書かないと、§21.2 の「1分ごとにscan」を文字どおり読んで、収束済みのAttemptを毎分扱い続けることになる。
- 検討した別案: (1) Orderをprimary entityにする案。Orderに複数のAttemptがありうるため採らなかった。(2) `details` に金額を入れる案。金額の観測値はlog（`SPEC-160` `OBS-PAY-003`）で足りるため採らなかった。(3) 判定不能を常に30分まで待つ案。結果が変わらない不整合のReviewを遅らせるだけなので採らなかった。(4) `condition` を `dedupe_key` に含める案。同じincidentの再試行で観測が変わるとCaseが増え、`REL-REC-013` に反するため採らなかった。(5) 「Orderが `PREPARED` でない」場合だけを即時とし、期限・資源の理由は30分まで待つ案。安全性は変わらないがReviewが最大30分遅れるため採らなかった。(6) Karaokeの時間条件を `PAY_BINDING_INCONSISTENT` とする案。時刻の窓の条件であり、StripeとDBのデータの食い違いではないため採らなかった。
- 変更しない場合の影響: PR-L1-3d のReviewの分岐（判定不能、30分の超過、Sessionの不整合）を実装できず、`UNKNOWN` のAttemptがReviewされないまま残る（`REL-PAY-005` を満たせない）。
- 影響を受ける可能性がある仕様書: `SPEC-100`（§43の対象FKと `details`。列・CHECK・indexは変えない。同じ変更で改めた）、`SPEC-110`（§48.3.8 は両方のreasonを既にallowlistに持ち、§49 は `details` と `dedupe_key` を返さない。§29 は参照するだけ。変更不要）、`SPEC-160`（`OBS-REC-005` の一般の条件で `RECURRENCE` を判定でき、金額の観測値は `OBS-PAY-003` のlogに出す。変更不要）、`SPEC-130`（Consistency Reviewの一覧はreasonを表示するだけ。変更不要）、`SPEC-070`（`PAY-REC-001`・`PAY-REC-002` を参照するだけ。変更不要）、`SPEC-170`（§50・§51のTest。同じ変更で改めた）。
- 範囲外として残す事項: (1) 最新のAttemptが `SUCCEEDED` なのにPayment Bindingがない不整合（`SPEC-110` §29 の結果の記録が通常は作らない状態）と、`UNKNOWN` のAttemptが返されたSessionと同じSession IDのPayment Bindingを持つ状態（`SPEC-100` §21 の一意制約に当たる。どちらも欠陥でしか生じない）を、どの照合が検出し、どう分類するか。§21.2 の対象は `UNKNOWN` と60秒を過ぎた `PENDING` だけであり、§42 のOrder `PREPARED` の行も本状態の検出を定めていない。検出の主体を定めることは新しい振る舞いになるため、別のUCRで定める。その場合も `REL-REC-020` のkeyを使う。(2) 終端のOrderに付いたCaseのうち、Attemptが `UNKNOWN` のままのものを解決する手段（§46 のPreconditionはOrder `PREPARED` / `REVIEW_REQUIRED`。Attemptが `FAILED` になった後は `REL-REC-020` の条件でresolveできる）。(3) 30分より前の即時のReviewのCaseに対する手動の回復。§46 のTriggerは「30分reconciliation後も未解決」のままであり、30分より前に `API-ADM-REC-003` を使えるか、使う場合にscheduled reconciliationだけがProvider操作を行うとする §21.2 との関係をどうするかは定めていない。(2)・(3) は `UCR-150-009` の範囲外の事項と合わせて別のUCRで扱う。(4) §42 のOrder `PREPARED` の行の「Checkout unknown」のReviewと本UCRの関係。§21.2 の対象のAttemptについて、Order `PREPARED` の照合が別にCaseを起票しないことは、L3-4 のscanの設計とともに定める。
- **本書側反映:** §21.2 `REL-PAY-015`、§42、§43、§44 `REL-REC-020`、Acceptance 58。
- **残作業:** 実装（照合の判定不能の分岐とCaseの記録はPR-L1-3d、Case表への権限はPR-L1-3d、scanからの除外はL3-4）は後続のPull Requestで行う。

### UCR-150-009

- **Status:** `INCORPORATED`（`SPEC-150 v2.9.0`、`SPEC-170 v2.17.0`。プロジェクト所有者の決定、2026-12-17。unresolvedのCaseがあるときの適用は2026-12-18、その後のOrder `REVIEW_REQUIRED` の回復は2026-12-19、Caseのpost-verification、bindの前のlookupとその結果の鮮度の確認は2026-12-20。`SPEC-000` §8）
- 対象: `SPEC-150`（§21.2 `REL-PAY-014`、§42の「Checkout Attempt `UNKNOWN`」行と「Order `REVIEW_REQUIRED`」行、Acceptance 59）。参照: `SPEC-070`（`PAY-CHK-007`、`PAY-CHK-010`）
- 改訂前の仕様: §21.2 は「Session非作成 / 再利用不能がAuthorityから明確」なら `creation_result=FAILED` とし、`PAY-CHK-010` の新しいAttemptを許すと定めていた。`400` `invalid_request_error` を非作成の確定に使わないことは定めるが、何を「明確」とみなすかを定めていなかった。
- 要求する変更（決定）: 同じkey・同じparamsのsame-key result recoveryがSessionを返し、そのSessionのread-only lookupが `status=expired` かつ `payment_status=unpaid` を返した場合だけを「再利用不能がAuthorityから明確」とする。§21.2 の照合では、非作成を確定する観測を定めない。それ以外は判定不能として30分まで照合を続け、30分で `REL-PAY-005` に従う。この基準は、Attemptに `UCR-150-008` のunresolvedのCaseがあるかによらず適用し、そのCaseとOrderは変えない（2026-12-18の再レビューを受けて明記。`REL-PAY-014`）。その後のOrder `REVIEW_REQUIRED` は、Order `FOR UPDATE` の後に、そのOrderのPayment Bindingが1行もなく、Checkout Attemptが1件以上あってすべて `FAILED` であることを確かめたうえで、§42 のOrder `REVIEW_REQUIRED` の照合がProviderを呼ばずに `REVIEW_REQUIRED -> PAYMENT_FAILED` へ進めてAllocation / Holdを解放し（`REL-REC-018`）、CaseはOrderが終端へ収束した後にだけ §55 のstale Caseとして `API-ADM-REC-007` でresolveする。そのpost-verificationは、Session IDを保存せず30分の後にProviderを呼ばないためStripeを照合し直せないので、Providerを呼ばず、Attemptが `FAILED`、そのAttemptのPayment Bindingがない、Orderが終端のState、の3つをcurrent stateで確かめる（`REL-REC-020`。Pull Request #164 の続くレビューを受けて明記）。この経路にはPayment Bindingがなく、`FAILED` への変更もSession IDを保存しないので、Payment Bindingを前提とする §47 `API-ADM-REC-004` は使わず、`FAILED` が確定した非作成 / 再利用不能をAuthorityとする（`REL-REC-001`）。新しいOperation・State・列は加えない（Pull Request #164 のレビューを受けて明記）。
- 理由: `FAILED` は同じOrderに新しいSessionを作ることを許すため、誤れば支払可能なSessionが2つになる（`PAY-CHK-009`・`PAY-CHK-011`）。`expired` のSessionは `complete` にならない（`PAY-CHK-007`）ので、同じkeyのSessionが失効していれば、そのkeyで支払が成立することはない。Stripeは非作成を権威をもって示す手段を持たず、`400` も非作成の確定に使えない（§21.2）。
- 検討した別案: (1) `FAILED` の分岐を作らず、30分で常にReviewにする案。§21.2 の3つの収束先の1つを使わないことになるため採らなかった。(2) `400` を非作成とみなす案。§21.2 が禁じており、Stripeの権威ある契約か実機の検証が要るため採らなかった。(3) bindを先に試み、same-key result recoveryの応答だけでbindする案（初版）。応答は保存済みの結果であり、Stripe側で早く失効したSessionをbindすると、購入者が支払えないURLを受け取り、Payment Deadline + 5分まで収束しないため、Pull Request #164 のレビューを受けて、bindの前にlookupで現在の状態を確かめる形に改めた。さらに、lookupの後にprocessが長く停止すると古い `open` の結果でbindしうるため、続くレビューを受けて、`open` の結果でbindできるのを、lookupを送る前から単調時計で §9 の「generic reconciliation item processing」の15秒以内に限った（新しい値は設けない）。
- 変更しない場合の影響: PR-L1-3d の `FAILED` の分岐を実装できない（または実装ごとに基準が変わる）。なお、Sessionの `expires_at` は起点 + 31分なので、30分の照合の窓の中でこの分岐に入るのは、Stripe側で早く失効した場合に限られる。
- 影響を受ける可能性がある仕様書: `SPEC-070`（§13。`PAY-CHK-010` の「安全に確定」を参照するだけ。変更不要）、`SPEC-110`（§48.5 `API-ADM-REC-003` と §30。下記の範囲外の事項）、`SPEC-130`（`API-ADM-REC-003` のwiring。下記の範囲外の事項）、`SPEC-170`（§50・§51のTest。同じ変更で改めた）。
- 範囲外として残す事項: 手動の回復（`SPEC-110` §48.5 `API-ADM-REC-003`、本書 §46、`SPEC-130` のRecovery UI）は「Provider非作成が明確」な場合だけAttemptを `FAILED` にできると定めている。本UCRは非作成を確定する観測を定めないため、30分のReviewの後にSessionが失効したAttemptは、手動の回復でも `FAILED` にできず、Caseも解決できない。手動の回復にも「非作成 / 再利用不能」（`REL-PAY-014` と同じ基準）を許すか、30分の後にSessionをどう得るか（`REL-PAY-005` との関係）、`SPEC-110` §30 の表の「Session非作成が確定」の書き方は、別のUCRで定める。
- **本書側反映:** §21.2 `REL-PAY-014`、§42（「Checkout Attempt `UNKNOWN`」行と「Order `REVIEW_REQUIRED`」行）、Acceptance 59。
- **残作業:** 実装（照合の `FAILED` の分岐）はPR-L1-3dで行う。§42 のOrder `REVIEW_REQUIRED` の照合のうち本UCRの遷移は、その照合を実装するPRで行う。

### UCR-150-010

- **Status:** `INCORPORATED`（`SPEC-150 v3.1.0`、`SPEC-110 v2.26.0`、`SPEC-070 v2.6.0`、`SPEC-160 v2.14.0`、`SPEC-170 v2.20.0`。プロジェクト所有者の決定、2026-12-22。`SPEC-000` §8）
- 対象: `SPEC-150`（§11 の「Stripe Checkout Session expire（`REL-PAY-016` の手順）」行、§22 `REL-PAY-016`、§65 の `REL-PAY-*` の行、Acceptance 60）、`SPEC-110`（§30 手順3と表）、`SPEC-070`（§6 の `EXPIRED` の定義、§11、§25、§26、§27 の3、§28 `PAY-FLR-003`、§30）、`SPEC-160`（`OBS-PAY-010`、§59 の74）、`SPEC-170`（§17.1、§18、§32、§49）
- 改訂前の仕様: `SPEC-070` §27 は、`AWAITING_PAYMENT` の明示cancelで「Active Checkoutの支払可能性を終了させるProvider operationを行い、その結果を確認する」と定め、`SPEC-110` §30 は照会・失効の一時失敗または結果不明を `424 STRIPE_TEMPORARY_FAILURE` とする。§9 はStripeの副作用のある呼出しのtimeoutを `UNKNOWN_RESULT` とするが、§11 の表にCheckout Sessionの失効（支払可能性の終了）の行がなく、自動retryの回数・間隔・期限、失効のStripe idempotency key（`SPEC-100` §20 の `stripe_idempotency_key` はSessionの作成用であり、`SPEC-070` §30 の一覧にも失効の行がない）、Sessionが `open` でないことによるStripeの拒否の扱い、結果の確認に何を使うか、失効の呼出しの記録が定められていなかった。
- 要求する変更（決定）: (1) 1回の処理を「lookup → `open` のときだけ失効を1回 → 失効の応答で確認できなければlookup」とし、結果を「成功Paymentあり」「終了を確認」「未確定」の3つにする（`REL-PAY-016`）。(2) 失効とlookupは自動retryせず、再試行はcallerの次の要求（`API-ORD-002` では同じ、または別のTransport keyの要求）に任せる（§11 の行）。(3) 失効のStripe idempotency keyは、Checkout Attemptの `public_ref` から `checkout-expire:<public_ref>` として導出し、DBに保存しない。(4) 失効の応答が同じSessionを `status=expired` かつ `payment_status=unpaid` で返せば、それを確認とする。(5) 失効の拒否（`open` でないことによるものを含む）・結果不明・一時失敗は、拒否の理由で判定せず、lookupの結果だけで判定する。同じkeyの処理中を示す `409` は `UNKNOWN_RESULT` とする。(6) Sessionの作成で失効後の回復（`after_expiration.recovery`）を有効にしない（`SPEC-070` §11）。(7) 終了の確認の後、解放のtransactionより先に `checkout.session.expired` のWebhookがOrderを `EXPIRED` にした場合は、`SPEC-110` §30 の既存の「手順4で前提が変わった」行（`409 STATE_CONFLICT`）とし、新しい応答を設けない。このOrderは `EXPIRED` で終わり、`SPEC-070` §6 の `EXPIRED` の定義、§26、`PAY-FLR-003` と §25 の表に、Payment Deadlineの前に失効したSession（明示cancelの失効によるものを含む。Webhookの処理は失効の原因を区別しない）の `checkout.session.expired` を処理し、未支払と失効を確かめた場合は、Payment Deadlineの前でも `EXPIRED` になることを明記する（起票時のレビューを受けて利用者が決定、2026-12-22。§20 のWebhookの処理は変えない）。新しいState、API、Capability、error code、DBの列は追加しない。
- 理由: 失効の回数・期限やkeyを実装が決めると、§8 の分類と `REL-RTY-001` を実装が解釈することになる。`API-ORD-002` は同期のHTTP要求なので、Providerの呼出しを最大3回（約30秒）に抑え、retryの層をClientのreplayの1層に保つ（`REL-RTY-006`・`REL-RTY-007`）。失効は `open` から `expired` への一方向の変化で、replayで繰り返しても重複した副作用がない。keyを導出すれば §8 の「Provider key: 必ず同じ」を列の追加なしに満たし、port（Checkout Attemptの `public_ref` を受け取る）の形も変わらない。Stripeは `open` でないSessionの失効を拒否するが、拒否のerror codeを公開していないため、codeに頼らずlookupで判定する。拒否を失敗と扱うと支払済みのSessionを見落としうる。`expired` のSessionは以後の処理が起きないため（`PAY-CHK-007`）、失効の応答の `expired` かつ `unpaid` は確認に使える。失効後の回復を有効にすると、失効させたSessionの複製としてbindされていない別のSessionが作られ、取消・失効の後に支払が成立しうる。
- 検討した別案: (1) 要求の中で同じkeyの失効を自動retryする案（例: 初回 + 2回）。`424` の頻度は下がるが、要求が50秒前後に延び、§11 の値を新しく決める必要があるため採らなかった。(2) 失効にStripe idempotency keyを使わない案。状態で冪等なので重複の害はないが、§8 の「必ず同じkey」の例外を設けることになるため採らなかった。導出したkeyでは、最初の結果が `500` で保存されると同じ結果が返り続けるが、支払が成立しないままSessionが失効すれば、Sessionの `expires_at`（作成から約31分）の後は最初のlookupで終了を確認できる（その間に支払が成立すれば成功Paymentありとなる）。(3) keyをDBに保存する案。列の追加とmigrationが要るため採らなかった。(4) 失効の応答によらず常にlookupで確認する案。呼出しが1回増えるだけで、応答と同じ基準の確認になるため採らなかった。(5) 特定のerror codeのときだけlookupし、他の `4xx` は未確定とする案。Stripeの非公開のcodeに依存するため採らなかった。(6) (7) の場合に `200` を返す案。`CANCELED` でないOrderに `200` を返すことになり、応答の意味を変えるため採らなかった。(7) `SPEC-070` §20 を改め、Payment Deadlineの前の失効のWebhookではOrderを変えず、取消のreplayか期限後の照合に任せる案。Webhookの処理にDBとStripeの時計による期限の判定が加わり、改訂の範囲が広がるため採らなかった。
- 変更しない場合の影響: `API-ORD-002` の `AWAITING_PAYMENT` の取消をStripeへ配線できない（PR-L1-2e-4 のadapterの回数・key・拒否の扱いが決まらない）。
- 影響を受ける可能性がある仕様書: `SPEC-110`（§30。手順3と表の対応、表の下の注。応答・error codeは変えない。同じ変更で改めた）、`SPEC-070`（§6、§11、§25、§26、§27 の3、`PAY-FLR-003`、§30。同じ変更で改めた）、`SPEC-030`（`AWAITING_PAYMENT --> EXPIRED` の「支払確定前に有効期限が終了」はSessionの失効で成り立つ。変更不要）、`SPEC-160`（`OBS-PAY-010`、§59 の74。新しいevent名・項目は加えない。同じ変更で改めた）、`SPEC-170`（§17.1、§18、§32のTest、§49のretry matrixのmirror。同じ変更で改めた）、`SPEC-100`（列を加えない。変更不要）、`SPEC-090`（§12.5 は下記の範囲外の事項）。
- 範囲外として残す事項: (1) `SPEC-090` §12.5（時間条件を満たさないKaraokeのSessionの終了）と、照合（§42 等）が行う支払可能性の終了への `REL-PAY-016` の適用。その経路を実装する前に後続のUCRで定める。(2) 取消の後のPayment Bindingの `is_active`（仕様に変更の要求がない）。(3) `KARAOKE_PURCHASE` のOrderの取消（`SPEC-110` §30 が後続のUCRに回している）。
- **本書側反映:** §11 の「Stripe Checkout Session expire（`REL-PAY-016` の手順）」行、§22 `REL-PAY-016`、§65 の `REL-PAY-*` の行（`PAY-FLR-*` を加えた）、Acceptance 60。
- **残作業:** 実装（Stripeの失効のadapter、`API-ORD-002` のbootstrapの配線、Provider Contract Smoke）はPR-L1-2e-4で行う。

### UCR-150-011

- **Status:** `INCORPORATED`（`SPEC-150 v3.2.0`、`SPEC-100 v2.15.0`、`SPEC-110 v2.35.0`、`SPEC-170 v2.22.0`。プロジェクト所有者の決定、2026-12-26。`API-ADM-REC-004` の応答はレビューを受けて同日に決定。`SPEC-070` §19 との順序はPull Request #173 のレビューを受けて同日に `SPEC-070 v2.7.0` へ反映。`SPEC-000` §8）
- 対象: `SPEC-150`（§23 `REL-PAY-017`、§43、§44 `REL-REC-021`、Acceptance 61）、`SPEC-070`（§19 `PAY-WHK-017`）、`SPEC-100`（§43）、`SPEC-110`（§32 手順14・15、§32.1、`API-ADM-REC-004`）、`SPEC-170`（§32）
- 改訂前の仕様: `REL-PAY-011` は、constraint inconsistencyやresource reuseで安全なConfirmationができない場合、Orderを `REVIEW_REQUIRED` へ進められるなら進め、Caseを作ると定め、`SPEC-070` `PAY-CFM-006` はAllocationの不足やcapacity invariantを満たせない場合にRecoveryへ送ると定めていた。`SPEC-100` `DB-ORD-003` は確定の時にOrder totalとOrder Itemの合計を再計算するとしていた。しかし、確定のtransactionの中で何を前提として確かめるか、そのときのreason・`dedupe_key`・対象FK・`details`・Webhook Receiptの状態が決まっていなかった（§44 の `REL-REC-007` の具体化は `REL-REC-016`・`019`・`020` だけだった）。`SPEC-110` §32 手順15 は「PurposeごとのBusiness Confirmation transaction」を求めるが、呼ばれたtransactionとOrderのPurposeが食い違った場合の扱いもなかった。
- 要求する変更（決定）: (1) Business Confirmation transactionは、lockの取得の後、状態を変える前に、OrderのPurpose、Order totalとOrder Itemの合計、Payment Bindingの金額・通貨、Entry Ticket Order ItemごとのHELD Allocation、Offeringの `held_quantity`、Payment BindingのPaymentIntent・Charge（`SPEC-070` `UCR-070-004`）を確かめ、成り立たなければ確定しない（`REL-PAY-017`）。(2) そのとき、同じtransactionでOrderを `AWAITING_PAYMENT` なら `REVIEW_REQUIRED` にし（既に `REVIEW_REQUIRED` なら変えない）、Caseを記録し、Webhookから呼ばれた場合はReceiptを `REVIEW_REQUIRED` にする。Allocation・counter・権利・Notification Request・Payment Bindingは変えない。(3) reasonは既存の `PAY_CONFIRMATION_INCONSISTENT` とし、`dedupe_key` は `r150:PAY_CONFIRMATION_INCONSISTENT:order:<order_public_ref>:epoch-<n>`、`<n>` は同じreason・同じOrderのresolved Caseの件数 + 1をOrderのrow lockの下で数える。(4) 対象FKは `order_id` と `payment_binding_id`。(5) `details` は有限の列挙の `condition` だけとする。(6) CaseのINSERTは一意制約の競合でtransactionを中止しない形で行い、Receiptの記録を続ける（`REL-REC-021`）。(7) §42 の照合から呼ばれた場合は、記録したitemを完了として扱う。`API-ADM-REC-004` から呼ばれた場合は、`REL-REC-018` と同じく、Caseをcommitしてから既存の `409 CONSISTENCY_REVIEW_REQUIRED` を返す。Transport Idempotencyの記録は、成功の場合と同じ位置（`SPEC-110` `API-IDM-004`、`SPEC-100` `DB-IDM-002`）でINSERTし、同じcommitで確定する（Pull Request #173 のレビューを受けて、当初の「記録を書かない」を改めた。Orderの `AWAITING_PAYMENT` から `REVIEW_REQUIRED` への変更は業務更新であり、管理者のOperationは業務rowのlockより前に記録をINSERTするため、記録を書かない例外は共通規則と食い違い、savepoint等の追加の契約を要する）。(8) Orderが `PREPARED` なら確定へ進まず何も変えない。Payment Bindingの更新の一意制約（`23505`）はconsistency failureとして全体をrollbackし、Caseを作らない（`REL-PAY-017`）。(9) `SPEC-070` §19 の11（同じPaymentが別のOrderに使われていない）と12（Allocation / Hold / Domain precondition）は、確定のtransactionの前ではなく、(1) の確認で確かめる。transactionの前の検証（`SPEC-110` §32 手順14）は、これらを理由に確定を止めない（`SPEC-070` `PAY-WHK-017`）。§19 は「すべて検証できるまでBusiness Confirmationへ進めない」と定めていたため、文字どおりにはtransactionの前に止まり、(2) の記録に届かなかった。これらはBusiness Databaseの状態で、並行する確定・解放と競合するため、lockの下でしか正しく判定できない。
- 理由: Caseの起票の場所とkeyを実装ごとに推測すると、同じincidentの再試行（同じEventの再受信、同じSessionを指す別のEvent、照合、`API-ADM-REC-004`）でCaseが増えるか、別のincidentが同じCaseに潰れる。Payment successのBusiness Causeは `(Order, Stripeの支払)` で、1つのOrderの確定は1回だけなので、Orderをprimary entityにする（Checkout Attemptと違い、1つのOrderに複数の確定はない）。Webhookからの確定では、Caseの一意制約の競合でtransactionが中止されると、Receiptの `REVIEW_REQUIRED` が残らず、同じEventを再処理し続ける。
- 計画メモの事項（R-6）の扱い: release計画のメモ（仕様ではない）は「Entry以外の目的のOrderが確定に来たら確定せずReview」とする暫定の扱いを求めていた。本書 §1 は実装段階でReliabilityを分断しないと定め、`SPEC-200` `UCR-RELSCOPE-001` も仕様本文の段階表現なしに受入判定できる形を選んでおり、Goods・複合の確定（`SPEC-070` §24・§24.1）は通常の振る舞いである。このため「暫定」の規則は書かず、段階によらない `ORDER_PURPOSE_MISMATCH`（呼ばれた確定のtransactionとOrderのPurposeの食い違い。完成形でも振り分けの欠陥として起こりうる）を前提に加えた。GoodsのOrderをEntryの確定のtransactionへ渡した場合は、この前提で確定せずReviewになる（`SPEC-110` §32 手順15 は、Purposeごとのtransactionへ渡すことを求める）。Goodsの確定がないbuildでGoodsのOrderが確定に来ないようにすることは、仕様ではなくrelease計画（手順書）の条件として扱う（Goodsの販売を開けない）。
- 検討した別案: (1) `condition` ごとに別のreasonを使う案（counterの不足を `ENT_OFFERING_COUNTER_INCONSISTENT` にして `REL-REC-019` のCaseと同じkeyに収束させる、など）。`REL-REC-018` は**未払い**のOrderの解放であり、確定は**支払済み**のOrderで、復旧の手順（`API-ADM-REC-004`、返金）が違うため採らなかった。(2) `details` に不足したOfferingのPublic Reference（`target_refs`）を入れる案。調査とpost-verificationはcurrent stateで行うため採らなかった。(3) `condition` を `dedupe_key` に含める案。同じincidentの再試行で観測が変わるとCaseが増え、`REL-REC-013` に反するため採らなかった。(4) 計画メモのとおり「Goodsの確定を実装するまで」の暫定の規則を本文に書く案。段階表現になるため採らなかった。(5) 競合を `REL-REC-020` と同じくrollbackで終える案。Receiptの記録が残らないため採らなかった。(6) `API-ADM-REC-004` で新しいerror codeを設ける案。既存の `409 CONSISTENCY_REVIEW_REQUIRED` が「通常競合でなくreviewが必要」を表すため採らなかった。(7) `API-ADM-REC-004` のReviewの分岐でTransport Idempotencyの記録を書かない案（`REL-REC-018` の `API-ORD-002` と同じ扱い。当初の決定）。`REL-REC-018` はOrderを変えないが、本規則はOrderを `REVIEW_REQUIRED` にする業務更新であり、`SPEC-110` `API-IDM-004`・`SPEC-100` `DB-IDM-002` の例外を新たに要するため、Pull Request #173 のレビューを受けて採らなかった。
- 変更しない場合の影響: PR-L1-4b のReviewの分岐を実装できず、PR-L1-4c・4d・`API-ADM-REC-004` がそれぞれ別のkeyを作るおそれがある。
- 影響を受ける可能性がある仕様書: `SPEC-100`（§43の対象FKと `details`。列・CHECK・indexは変えない。同じ変更で改めた）、`SPEC-110`（§32 手順15、§32.1、`API-ADM-REC-004` の応答。同じ変更で改めた。§32.2 は既存の `REVIEW_REQUIRED`・`FAILED_RETRYABLE` の行を使い、§48.3.8 は `PAY_CONFIRMATION_INCONSISTENT` を既にallowlistに持ち、§49 は `details` と `dedupe_key` を返さない。変更不要）、`SPEC-070`（§19 の11・12を確定のtransactionの確認に割り当てた `PAY-WHK-017`。同じ変更で改めた。`PAY-CFM-006`・`PAY-REC-001` は参照するだけ）、`SPEC-160`（`OBS-REC-005` の一般の条件で `RECURRENCE` を判定でき、金額の観測値は `OBS-PAY-003` のlogに出す。変更不要）、`SPEC-130`（Consistency Reviewの一覧はreasonを表示するだけ。変更不要）、`SPEC-170`（§32のTest。同じ変更で改めた）。
- 範囲外として残す事項: (1) Karaoke・Goods・複合の確定の前提の `condition`（`PAY-CFM-008`〜`010`、`PAY-CFM-012`）。それぞれの確定の実装の前にUCRで `REL-PAY-017` の表へ加える。(2) 終端のOrderへの支払成功（`SPEC-070` `PAY-WHK-013`、`REL-PAY-012`）のCaseのreasonとkey。(3) 有効なPayment BindingがあるのにOrderが `PREPARED` の場合（`SPEC-070` §20 の考え方）のCaseと、Webhookから呼ばれた場合のReceiptの結果・HTTP応答（`SPEC-110` §32 手順16・§32.2）。(4) 確定のtransactionの前の検証（`SPEC-110` §32 手順14。amount / currency / correlationの不一致、`SPEC-070` `PAY-WHK-015`）のCaseのreasonとkey。(2)〜(4) はWebhookの振り分け（PR-L1-4c）の前にUCRで定める。(5) `CONFIRMED` の後の再試行で、取り直したPaymentIntent・Chargeが保存済みの値と違う場合の扱い（`PAY-CFM-005` の再試行として何も変えない現在の規則で足りるか）。(6) Notification Requestの同じBusiness Causeの内容の食い違い（`SPEC-120` §8.3）のCaseのreasonとkey（どのUCRにも割り当てていない。`UCR-150-004` はOffering / Goods全体のcounterの照合のCaseの予約であり、これとは別）。(7) 本規則のCaseのうち `ORDER_PURPOSE_MISMATCH` 以外は、支払済みのOrderが `REVIEW_REQUIRED` のまま残り、`API-ADM-REC-004` も同じ前提で確定できず、返金（`SPEC-070` §38）は `CONFIRMED` を前提とするため、現在の仕様では回復の操作がなく、Caseはresolveできないまま残り、`SPEC-160` のaging alertの対象になる（Entry Ticket Offeringのcounterの手動の修復のRunbookもない。§56 はGoodsだけを定める）。回復の操作は別のUCRで定める。
- Pull Request #173 のレビューを受けて、次を明記した。(a) Caseのresolveは、`CONFIRMED` で §47 のPost verificationを満たす場合と、未支払側の終端のState（`PAYMENT_FAILED`・`CANCELED`・`EXPIRED`）でStripe上の支払が成功していない場合に限る（`SPEC-030` §11.4 では `CONFIRMED` も終端のStateであり、「終端のStateへ収束」だけでは権利の欠けた `CONFIRMED` のCaseもresolveできると読めるため）。(b) `SPEC-110` `API-ADM-REC-004` でPaymentIntent・Chargeの取得を求めるのは確定の分岐だけで、未支払の分岐は従来どおり未支払を示すStripeの結果で判定する。(c) `23505` でrollbackするのは確定のtransaction全体で、`SPEC-160` `OBS-AUD-012` のimportant failureのAuditは既存の規則に従って記録する。
- **本書側反映:** §23 `REL-PAY-017`、§43、§44 `REL-REC-021`、Acceptance 61。
- **残作業:** 実装（確定のtransactionの前提の確認とCaseの記録、Case表への権限）はPR-L1-4b（権限はPR-L1-4b-0）で行う。

### UCR-150-012

- **Status:** `INCORPORATED`（`SPEC-150 v3.3.0`、`SPEC-070 v2.8.0`、`SPEC-110 v2.45.0`、`SPEC-100 v2.18.0`、`SPEC-170 v2.24.0`、`SPEC-140 v2.11.0`。プロジェクト所有者の決定、2026-12-31。`SPEC-000` §8）
- 対象: `SPEC-150`（§23 `REL-PAY-017` の終わりから3つ目の箇条、`REL-PAY-018`・`REL-PAY-019`（新設）、§27 `REL-WHK-007`・`REL-WHK-010`（新設）、§43、§44 `REL-REC-021`・`REL-REC-022`（新設）、Acceptance 62）、`SPEC-070`（§10 `PAY-CHK-005`、§18 `PAY-WHK-013`、§19（冒頭・`PAY-WHK-015`・`PAY-WHK-017`）、§20、§21 `PAY-CFM-015`、§55）、`SPEC-110`（§32 手順11・12・14・15・Trace、§61 Acceptance 78、§66）、`SPEC-100`（§43、§48、§70）、`SPEC-170`（§32、§78）、`SPEC-140`（§50 `SEC-PAY-011`、§101.15）
- 改訂前の仕様: `SPEC-070` `PAY-WHK-013` は終端のOrderへの支払の成功を、`PAY-WHK-015` はamount / currency / correlationの不一致を、`PAY-CHK-005` はPayment Bindingへ解決できないSessionを、§20 は `checkout.session.expired` の各Stateを、それぞれConsistency Review Case・Review・Recoveryへ送ると定め、§43 は `PAY_LATE_SUCCESS_RESOURCE_REUSED` と `WEBHOOK_CORRELATION_UNRESOLVED` を定めていた。しかし、Webhookで確定しない分岐のreason・`dedupe_key`・対象FK・`details`、Webhook Receiptの結果とHTTP応答、Orderの扱い、記録するtransactionは決まっていなかった（`UCR-150-011` の範囲外の事項 (2)〜(4)）。`REL-PAY-017` は、確定のtransactionがlockの後に終端・`PREPARED` を読んだ場合のCaseとReceiptを対象外としていた。§20 は `REVIEW_REQUIRED` のOrderを挙げず、Bindingが非activeの場合と、Webhookの失効でcounterが不足した場合（`REL-REC-018`）のReceiptの結果もなかった。
- 要求する変更（決定）: (1) `checkout.session.completed` で、取り直したSessionが `complete`・`paid` でなければ一時失敗（Receipt `FAILED_RETRYABLE`）とする。(2) transactionの前に、Payment Bindingの非active、Sessionの `mode`・金額・通貨・correlation（`client_reference_id`・`metadata.order_ref`・`metadata.checkout_attempt_ref`。欠落を含む）の不一致を確かめ、成り立てば確定のtransactionを呼ばず、Webhookだけが使うReview記録のtransaction（Order `FOR UPDATE` → Bindingの読み直し → lockの後のStateで判定）で、reason `PAY_CONFIRMATION_INCONSISTENT`・`REL-REC-021` のkey・`details` `{"condition": ...}` のCaseを記録し、Orderを `AWAITING_PAYMENT`・`PREPARED` なら `REVIEW_REQUIRED` にし（他のStateは変えない）、Receiptを `REVIEW_REQUIRED`（200）にする（`REL-PAY-018`）。(3) 確定のtransactionがlockの後にOrder `PREPARED` を読んだ場合は、同じReview記録のtransactionで `condition` `ORDER_PREPARED` として記録する。(4) 終端のOrderの場合（(2)の不一致がないとき）は、Orderを変えず、Payment BindingのPaymentIntent・Chargeの列を書かず、reason `PAY_LATE_SUCCESS_RESOURCE_REUSED`、`dedupe_key` `r150:PAY_LATE_SUCCESS_RESOURCE_REUSED:order:<order_public_ref>:epoch-<n>`、対象FK `order_id`・`payment_binding_id`、`details` `{}` のCaseを記録し、Receiptを `REVIEW_REQUIRED`（200）にする（`REL-REC-022`）。本書はこのCaseの収束条件を定めない。(5) `checkout.session.expired` は、Order `AWAITING_PAYMENT` ではlookupの結果で `EXPIRED` と解放（Receipt `PROCESSED`）、Stripe側の成功との矛盾（`complete`・`paid`）は `condition` `EXPIRED_EVENT_SESSION_PAID` のReview、それ以外は一時失敗とし、解放でcounterが不足すればReceipt `REVIEW_REQUIRED` とする。`PREPARED` は (3) と同じ。`REVIEW_REQUIRED`・`CONFIRMED`・終端とBindingの非activeは `IGNORED`（200）とする（`REL-PAY-019`）。(6) Payment Bindingへ解決できないSessionの `completed`・`expired` は、Stripeを照会せず、Caseを作らない。`completed` はReceiptを `REVIEW_REQUIRED`（200）とし、`webhook.stripe.correlation_failed` で観測する。`expired` はReceiptを `IGNORED`（200）とし、その後にbindされたSession（`REL-PAY-014` のlookupの後の失効）のOrderは §42 の照合が失効させる（`REL-WHK-010`。`expired` の扱いは、Pull Request #221 のレビューを受けてプロジェクト所有者が決定した）。(7) correlationの照合が値の欠落も不一致とするため、`SPEC-070` §10 の3を、`client_reference_id`・`metadata.order_ref`（Orderの `public_ref`）と `metadata.checkout_attempt_ref`（Checkout Attemptの `public_ref`）を設定する必須の規定に改める。(8) `expired` のReview記録のtransactionは、lockの後のStateが `PREPARED`（`ORDER_PREPARED`）、`AWAITING_PAYMENT` でlookupが `complete`・`paid`（`EXPIRED_EVENT_SESSION_PAID`）、終端でlookupが `complete`・`paid`（`REL-REC-022`。`PAY-WHK-013`）のいずれでもなければ何も記録せず `REL-PAY-019` のそのStateの行（終端・`REVIEW_REQUIRED`・`CONFIRMED` は `IGNORED`）に従い、支払の成功を確かめていない終端には `REL-REC-022` のCaseを作らない。Review記録のtransactionで読み直したBindingが非activeなら、`completed` は `BINDING_NOT_ACTIVE`、`expired` は `IGNORED` とする。確定のtransactionの前にBindingが非activeになった場合は `FAILED_RETRYABLE` とする。Webhookの失効でcounterが不足した場合のCaseのINSERTは、既存Caseがあってもtransactionを中止しない形で行う。(9) `REL-REC-021` のCaseは、Orderが `CONFIRMED` でも未支払側の終端でも、Orderを `CONFIRMED` にしたBinding以外（終端では全Binding）のPayment BindingのSessionが `status=expired` かつ `payment_status=unpaid` である（支払が成功しておらず、今後も成立しない）ことをStripe Authorityで確かめるまでresolveしない（二重の支払のおそれ。`details` の `condition` ではなくcurrent stateで判定する）。未支払側の終端のOrderの確定の根拠のSessionも同じ基準で確かめる（`UCR-150-011` の「支払が成功していない」では、`open` のSessionが後から支払われる場合を除けないため改めた。Pull Request #221 のレビュー）。確定のtransactionは、lockの後に非activeのBindingを読めばOrderのStateによらず何も変えずに戻る（`REL-PAY-017`）。(7) と (9) の方針（correlationの値の必須化、二重の支払のおそれのあるCaseをresolveしないこと）は、セルフレビューを受けてプロジェクト所有者が同日に決定した。(2) の不一致の判定は、PaymentIntent・Chargeが `succeeded` でないこと（`SPEC-070` `PAY-CFM-015` の一時失敗）と同時に成り立つ場合も不一致を優先し、`PAY-CFM-015` にその例外を加えた（Pull Request #221 のレビューを受けてプロジェクト所有者が決定した）。(8) と (9) の細部は、決定済みの方針（`PAY-WHK-013`、Q1、(9) の方針）をセルフレビューで見つかった順序に当てはめたものである。新しいState、API、Operation、Capability、error code、DBの列・CHECK・indexは追加しない。
- 理由: Caseの起票の場所とkey、Receiptの結果を実装ごとに推測すると、同じincidentの再受信でCaseが増えるか、Receiptが `FAILED_RETRYABLE` のまま同じEventを処理し続ける（`REL-WHK-005`、`REL-WHK-007`）。transactionの前の不一致と `PREPARED` は、Payment successのBusiness Causeが `(Order, Stripeの支払)` であることから、`REL-PAY-017` と同じくOrderをprimary entityとし、同じOrderのincidentを1件に収束させる（`REL-REC-021` の最後の箇条の予告）。終端のOrderへの支払の成功は、`API-ADM-REC-004` では回復できず（terminalから `CONFIRMED` への遷移は禁止。`PAY-ORD-001`）、回復の手順が違うため、既存の `PAY_LATE_SUCCESS_RESOURCE_REUSED` を終端のOrderに限って使い、終端でないOrderの資源の不足・再利用（`REL-PAY-017` の `ALLOCATION_NOT_HELD` 等）と分ける。`PREPARED` のOrderを `REVIEW_REQUIRED` にするのは、§42 のOrder `PREPARED` の照合が支払済みかもしれないOrderを失効させて資源を解放するのを止めるためである。Payment Bindingへ解決できないSessionは、Case表が対象FKを要する（`SPEC-100` §43）ためCaseにできず、metadataでOrderを引くことは §10 の4と `PAY-CHK-004` が禁じるので、Receiptの `REVIEW_REQUIRED` と観測で追跡する。自システムのSessionはPayment Bindingのcommitの後にだけURLを返す（`PAY-CHK-003`、`SPEC-110` §29 手順12）ので、待ってもBindingは現れず、retryしない。本UCRの分岐の多くは、通常の操作では生じない（自システムはSessionに `mode`・金額・通貨・correlationを設定し、BindingとOrder `AWAITING_PAYMENT` を同じtransactionで保存し、`is_active` を `false` にする経路を持たず、終端への遷移はStripeで支払が成立しないことを確かめてから行う）。生じるのは欠陥、out-of-bandな変更、Stripeの契約からの逸脱であり、自動修復しない（`REL-REC-003`）。
- 検討した別案: (1) 終端のOrderの支払の成功を `PAY_CONFIRMATION_INCONSISTENT` の `condition` とする案。`REL-PAY-017` が対象外とした扱いを覆し、`API-ADM-REC-004` で回復できるCaseとできないCaseが同じreasonに混ざるため採らなかった。(2) 新しいreasonを足す案。既存の未使用のreasonが残り、allowlist（`SPEC-110` §48.3.8）を変えることになるため採らなかった。(3) transactionの前の不一致を `PAY_BINDING_INCONSISTENT` と `REL-REC-020` のkey（Checkout Attemptをprimary entity）とする案。`REL-REC-020` のresolveの条件は `UNKNOWN`・`FAILED` のAttemptを前提とし、同じOrderの `REL-PAY-017` のCaseと分かれるため採らなかった。(4) 終端のCaseのresolveと返金の操作を本UCRで定める案。`SPEC-070` §38 の返金は `CONFIRMED` を前提とし、新しい返金の経路を発明することになるため採らなかった。(5) 確定のtransactionの中で終端・`PREPARED` のCaseとReceiptを記録し、全経路に適用する案。§42 の照合と `API-ADM-REC-004` の応答・Transport Idempotencyの記録まで決める必要があり、transactionの前の不一致には別のtransactionが要ることは変わらないため採らなかった。(6) 解決できないSessionのEventを一定時間 `FAILED_RETRYABLE` で待つ案。Bindingは現れないため採らなかった。(7) metadataでOrderを引いてCaseのFKにする案。`SPEC-070` §10 の4・`PAY-CHK-004`・`SPEC-140` `SEC-PAY-010` に反するため採らなかった。(8) 解決できないSessionの `expired` を `IGNORED` とする案。`SPEC-140` `SEC-PAY-011` の改訂が要るため採らなかった。(9) `expired` の矛盾を現在のStripe Authorityに従って確定へ進める案。§20 のConsistency Review Caseと食い違うため採らなかった。同じSessionの `completed` は `REVIEW_REQUIRED` のOrderも確定できる。(10) Sessionが `complete`・`paid` でない `completed` をReviewにする案。決済処理の途中かもしれない状態であり、`REL-PAY-016` が同じ状態を未確定とするため採らなかった。(11) 終端のOrderのPayment BindingにPaymentIntent・Chargeを書く案。`DB-PAY-008` の改訂が要るため採らなかった。
- 変更しない場合の影響: PR-L1-4c が、確定のtransactionの `not_confirmable`（`ORDER_TERMINAL`・`ORDER_PREPARED`・`BINDING_NOT_ACTIVE`）、transactionの前の不一致、Bindingのない `completed`・`expired`、`expired` の各Stateを、推測でReceiptの結果へ写すことになる。終端のOrderへの支払の成功が追跡されないか、別のkeyでCaseが重複する。
- 影響を受ける可能性がある仕様書: `SPEC-070`（§10 の3を必須の規定に改め、§10・§18・§19・§20 に参照と §20 の箇条の補足を加えた。現在の実装は3つの値を既に設定している。同じ変更で改めた）、`SPEC-110`（§32 手順11・12・14・15、§61。§32.2 は既存の `REVIEW_REQUIRED`・`IGNORED`・`FAILED_RETRYABLE` の行を使い、§48.3.8 は新しいreasonがないため変更不要。同じ変更で改めた）、`SPEC-100`（§43 の段落、§48 の行。列・CHECK・indexは変えない。同じ変更で改めた）、`SPEC-170`（§32 のTest。同じ変更で改めた）、`SPEC-160`（`consistency_review.lifecycle.changed`、`webhook.<provider>.correlation_failed`、`OBS-PAY-003`、`OBS-ALT-012` で観測できる。新しいevent・項目・metric・alertは要らない。変更不要）、`SPEC-140`（`SEC-PAY-011` に、Payment Bindingへ解決できない `checkout.session.expired` をReview boundaryへ送らない例外を加えた。それ以外は `SEC-PAY-011` のReview boundaryに合う。同じ変更で改めた）、`SPEC-130`（Consistency Reviewの一覧はreasonを表示するだけ。変更不要）、`SPEC-030`（`PREPARED --> REVIEW_REQUIRED` は既にある。変更不要）、`SPEC-180`（Case表の権限は `UCR-150-011` と同じ列で足りる。変更不要）。
- 範囲外として残す事項: (1) `REL-REC-022` のCaseと、`condition` `BINDING_NOT_ACTIVE` のCaseの収束条件と、終端のOrderへの支払・二重の支払を回復する操作（返金）。`UCR-150-011` の範囲外の事項 (7)（`REL-PAY-018`・`REL-PAY-019` で `REVIEW_REQUIRED` になった支払済みのOrderのうち、`API-ADM-REC-004` で確定できないものを含む）と合わせて別のUCRで定める。それまでCaseはunresolvedのまま `SPEC-160` `OBS-ALT-023`・`024` の対象になる。(2) §42 の照合と `API-ADM-REC-004` が確定のtransactionを呼び、lockの後に終端・`PREPARED`・非activeのBindingを読んだ場合のCaseと応答。それぞれの経路を実装する前（照合はPR-L1-4d）にUCRで定める。(3) Payment Bindingへ解決できないSessionのCaseと `WEBHOOK_CORRELATION_UNRESOLVED` の使い方。Case表にWebhook Receiptを指す列を足すschemaの変更を要するため、必要なら `SPEC-100` のUCRで扱う。(4) §42 の「Stripe Webhook `REVIEW_REQUIRED`」と「Order `REVIEW_REQUIRED`」の照合が、本規則で `REVIEW_REQUIRED` にしたReceipt・Orderを自動でrepairするか。照合のscanを設計するPR（L3-4）の前に定める。(5) 内部retryの枯渇（§27 の30分 / 6 attempts）の後のReceipt・Order（§42 の「Stripe Webhook `FAILED_RETRYABLE`」行はdetectionだけを定める）。(6) `UCR-150-011` の範囲外の事項 (1)（Karaoke・Goods・複合の確定の前提の `condition`）と (5)（`CONFIRMED` の後の再試行でPaymentIntent・Chargeが保存済みの値と違う場合）は変えない。(7) `refund.*` のEventの分岐（Refund Recordに対応しないEventは `UCR-150-013` で定めた）。
- **本書側反映:** §23 `REL-PAY-017`（終わりから3つ目の箇条）、`REL-PAY-018`、`REL-PAY-019`、§27 `REL-WHK-007`（参照）・`REL-WHK-010`、§43、§44 `REL-REC-021`・`REL-REC-022`、Acceptance 62。
- **残作業:** 実装（Webhookの振り分け、Stripeの取り直しの値の追加、Review記録のtransaction、`packages/application` の `condition` の一覧）はPR-L1-4cで行う。

### UCR-150-013

- **Status:** `INCORPORATED`（`SPEC-150 v3.6.0`、`SPEC-070 v2.9.0`、`SPEC-110 v2.48.0`、`SPEC-140 v2.13.0`、`SPEC-170 v2.27.0`。プロジェクト所有者の決定、2027-01-01。`SPEC-000` §8）
- 対象: `SPEC-150`（§23 `REL-PAY-018` の観測の箇条、§27 `REL-WHK-011`（新設）、Acceptance 64）、`SPEC-070`（§40）、`SPEC-110`（§32 手順11、§61 Acceptance 80）、`SPEC-140`（§50 `SEC-PAY-011`）、`SPEC-170`（§32、§78）
- 改訂前の仕様: `SPEC-070` §15 は `refund.created`・`refund.updated`・`refund.failed` を購読し、§40 はシステム外起点のRefundを未知のRefundとしてReviewの対象にすると定めていた。しかし、EventがRefund Recordに対応しない場合のWebhook Receiptの結果、HTTP応答、Caseの有無は決まっていなかった（`UCR-150-012` の範囲外の事項 (7)）。
- 要求する変更（決定）: Refund Recordに対応しない3種のEventは、業務の行を変えず、Stripeを照会せず、Caseを作らずに、Receiptを `REVIEW_REQUIRED`（200）とし、`webhook.stripe.correlation_failed` で観測する（`REL-WHK-011`）。新しいState、API、Operation、Capability、応答のerror code、DBの列・CHECK・index・権限は追加しない。
- 理由: 金銭に関わるEventを `IGNORED` にすると、§40 が求めるReviewの対象に残らない。対応する行は待っても現れないので、`FAILED_RETRYABLE` は再送とalert（`OBS-ALT-011`）を増やすだけである。Case表は対象FKの少なくとも1つを要し（`SPEC-100` §43）、EventからServer-side relationでたどれる行がない。`REL-WHK-010` の `checkout.session.completed` と同じ形になる。
- 検討した別案: (1) `IGNORED` とする案、(2) `FAILED_RETRYABLE` とする案。どちらも上の理由で採らなかった。(3) 返金の処理を実装するまで3種のEventを購読しない案。購読の設定を誤ったときの動作が決まらないままになるため採らなかった。(4) PaymentIntentからPayment Bindingを引いてCaseを作る案。追跡はしやすいが、`PAY-RFD-006`・`SEC-PAY-010` との整合と、Caseのreason・`dedupe_key` の新設が要るため、返金のWebhookの実装（PR-L1-7c）の前のUCRで検討する。
- 変更しない場合の影響: PR-L1-4cが結果を推測することになる。システム外のRefundが追跡されないか、同じEventの再送が続く。
- 影響を受ける可能性がある仕様書: `SPEC-070`、`SPEC-110`、`SPEC-140`、`SPEC-170`（同じ変更で改めた）。`SPEC-160`（`correlation_failed` と `OBS-ALT-012` で観測できる。項目と値は `UCR-160-009` で定めた）。`SPEC-100`・`SPEC-180`（列・権限を足さない。変更不要）。
- 範囲外として残す事項: (1) Refund Recordに対応するEventの処理。(2) 自システムのRefundのEventが、Refund IDの保存（`SPEC-070` §39 の5）より先に届いた場合。(1)・(2) は、Refund Recordを作る経路を使えるようにする前に定める。(3) 本規則で `REVIEW_REQUIRED` にしたReceiptの修復（`UCR-150-012` の範囲外の事項 (4) と同じ）。
- **本書側反映:** §23 `REL-PAY-018`（観測の箇条の参照）、§27 `REL-WHK-011`、Acceptance 64。
- **残作業:** 実装はPR-L1-4c-3で行う。

### UCR-070-001（SPEC-070起票）

- **Status:** `INCORPORATED`（`SPEC-150 v2.7.0`、`SPEC-070 v2.2.0`。プロジェクト所有者の決定、2026-12-04。`SPEC-000` §8）
- 対象: `SPEC-150`（`REL-PAY-008`、`REL-PAY-012`）
- 内容: Stripeへ送るSessionの `expires_at` をPayment Deadlineより後（DBとStripeの時計が一致していれば最大で約60秒後。Stripeの時計がDBより遅れていればその分さらに後）とし、その前にStripeが受け付けた支払を期限内の支払とした（`SPEC-070` `PAY-CHK-007`。Pull Request #137 のレビューを受けて、期限内かどうかは時刻の比較ではなく、当該Sessionが支払済みで完了したかで判定する形に改めた）。`REL-PAY-008` に、Sessionの `expires_at` より前は失効済みまたは失効の操作を確認できない限り支払成功の可能性を否定できないことを、`REL-PAY-012` に期限内の判定を加えた。§42 の閾値（Payment Deadline + 5分）は変えない。要求・理由・検討した別案は `SPEC-070` §55 `UCR-070-001` に記録した。
- **残作業:** なし（実装はPR-L1-3b以降で行う）。

### UCR-070-004（SPEC-070起票）

- **Status:** `INCORPORATED`（`SPEC-150 v3.2.0`）
- 対象: `SPEC-150`（§23 `REL-PAY-017` の `PAYMENT_REFERENCE_CONFLICT`）
- 内容: Payment Bindingの `stripe_payment_intent_id`・`stripe_charge_id`・`payment_completed_at`・`stripe_receipt_url` を、Business Confirmation transactionが確定と同じtransactionで、呼出し側がStripeから取り直した値で書くこととした（`SPEC-070` `PAY-CFM-015`）。既に別の値がある場合と、別のPayment Bindingが同じ値を持つ場合は、確定せず `REL-PAY-017` の `PAYMENT_REFERENCE_CONFLICT` とする。要求・理由・検討した別案は `SPEC-070` §55 に記録した。

### UCR-110-017（SPEC-110起票）

- **Status:** `INCORPORATED`（`SPEC-150 v2.5.0`、`SPEC-110 v2.17.0`。プロジェクト所有者の決定、2026-11-30。`SPEC-000` §8）
- 対象: `SPEC-150`（§9 のnormal DB statementの行、`REL-DB-010`、Acceptance 55）
- 内容: statement timeout（SQLSTATE `57014`）を自動retryしないこと（REL-DB-001の対象は `40001`・`40P01`・`55P03` のまま）、明示的なtransactionで `COMMIT` より前の文の `57014` は §8 の `TEMPORARY_FAILURE`（未commit）、`COMMIT` への `57014` はREL-DB-006の `UNKNOWN_RESULT` とすること、Clientの再試行は他の `DATABASE_TEMPORARY_FAILURE` と同じく §13 に従うことを定めた。HTTPの応答（`503 DATABASE_TEMPORARY_FAILURE`）は `SPEC-110` §50 が正であり、要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-017` に記録した。
- **残作業:** 実装（`packages/db` の分類、`COMMIT` への `57014` の扱い、`apps/api` の応答の写像）は後続のPRで行う。§11、§13、§15、statement timeoutの値は変更していない。

### UCR-110-035（SPEC-110起票）

- **Status:** `INCORPORATED`（v3.4.0。プロジェクト所有者の決定、2026-12-31。本改訂 v3.5.0 で、Caseの記録の途中で別の復元できないTokenに替わった場合の扱いを `REL-REC-023` に加えた。Pull Request #223 のレビュー、プロジェクト所有者の決定、2027-01-01）。
- 対象: §29（`REL-TQR-001`・`REL-TQR-003` の注記）、§30（`REL-TQR-007` の注記）、§31（`REL-TQR-010` の注記）、§43、§44（`REL-REC-023`）、§66。
- 内容: `API-TKT-003` で保存したQR Tokenを復元できない場合のCaseの `dedupe_key`・対象FK・`details`・post-verificationを定め、要求の経路と §42 の照合の分担を明記した。Entry Ticketだけを対象とし、Karaoke TicketのCaseは未定として残した。Caseの記録とrotationは、INSERTのFK検査とrotationの `FOR UPDATE` で直列化する（Pull Request #222 のレビュー）。新しいreason codeは追加していない。
- 残作業: `TQR_CHECKIN_STATE_INCONSISTENT`・`TQR_KEY_MIGRATION_FAILED`・`SECURITY_KEY_VERSION_INCONSISTENT` の `dedupe_key` は、§42 の照合を実装するときに定める（`UCR-150-004`）。同じときに、(1) key migration（`REL-TQR-006`）が読取りを許可したkey versionの行を復号できない場合のreason（`TQR_TOKEN_CORRELATION_INCONSISTENT` と `TQR_KEY_MIGRATION_FAILED` のどちらか）と、(2) 行のkey versionが読取りを許可したversionより新しい場合（設定を戻した場合）を「QR key-version migration incomplete」の照合の対象に含めることを、明記する。

### UCR-140-003（SPEC-140起票）

- **Status:** `INCORPORATED`（`SPEC-150 v2.2.0`）
- 対象: `SPEC-150`（§9、§58、§58.1、Acceptance 41）
- 内容: 共有rate limit storeの障害時のdeadline（250ms）、再試行禁止、短絡、Fail Closedを定義した。control semanticsは `SPEC-140` Part XIII、store wiringは `SPEC-180` が正である。
- **残作業:** なし。process-localの縮退運用は本書の契約に含めない（別UCRとして検討する）。

### UCR-100-004（SPEC-100起票）

- **Status:** `INCORPORATED`（`SPEC-150 v2.3.0`）
- 対象: `SPEC-150`（§18、§44、§55、Acceptance 53）
- 内容: Profile再select 0件時のConsistency Review起票とcommit後の409（`REL-AUTH-009`）、`dedupe_key` と `cause_discriminator`（epoch。`REL-REC-016`）、`API-ADM-REC-007` の収束条件（`REL-REC-017`）を定めた。Caseの対象列とCHECKは `SPEC-100` §43、API応答は `SPEC-110` §25 / §48.5 が正である。
- **残作業:** 実装（Case表、`API-AUTH-003`、`API-ADM-REC-007`）は後続のPRで行う。Identityが残り再provisionされないCaseはresolveできず、`SPEC-160` `OBS-ALT-023/024` のaging alertの対象のままとなる（alertは本改訂で変更しない）。`auth_subject` がout-of-bandに変更（UPDATE）された場合、旧Profileの誤った結び付きは本Caseでは検出・追跡されない（その検出と追跡は本UCRの範囲外。詳細は `SPEC-100` §70）。

### UCR-120-001（SPEC-120起票）

- **Status:** `INCORPORATED`（`SPEC-150 v3.0.0`）
- 対象: `SPEC-150`（§2、§3、§4、§5、§7、§9、§11、§26、§28、Part XIIの見出し、§37、§39、§42、§53、§58.1、§59、§63、§65、§66のAcceptance 26〜28・32、§68）
- 内容: Email ProviderをResendからZeptoMailに変えた。ZeptoMailにはIdempotency Keyが無いため、Email Unknown Resultの「same-key probe」（同じkeyでの再要求）を、同じAttemptのProvider Correlation Keyによる照合（受信済みWebhookの適用確認。Provider Result Lookupは使わない。G-d10。利用者の決定、2026-12-21）に置き換え、再送しない。時間割（最初4時間に8 probe、その後1時間ごとに18 probe、初回から22時間）は維持し、22時間で`BLOCKED` + `EML_PROVIDER_RESULT_UNRESOLVED`とする。23時間safe cutoffは削除した。Webhookのdedupe keyを`webhook_request_id`にした。MAJORとした（既存の`REL-RTY-004`・`REL-EML-008〜010`の意味が変わり、既存実装の再解釈を要するため。`SPEC-000` §7.1）。
- **追記（G-d9。利用者の決定、2026-12-21）:** §3の表と §9 `REL-TMO-001` のWebhook replay toleranceを、Stripe 300秒、ZeptoMail 過去24時間・未来300秒に分けた（`SPEC-140` `SEC-EML-013`。ZeptoMailの再配信は最初の配信の `ts` のまま届くため）。
- **追記（G-d10。利用者の決定、2026-12-21）:** S-7で、ZeptoMailのEmail Logs APIはログの行に `client_reference` を載せず、`client_reference` による絞り込みが完全一致ではないと分かったため、`REL-EML-009` と §53 からProvider Result Lookupを除き、Webhookだけで照合するとした（`SPEC-120` §28.3、`OPEN-MAIL-6`）。
- **追記（PR #165 のレビュー、2026-12-22）:** `REL-EML-009` のprobeと `REL-WHK-009` の再照合が、provider callの途中に届いて未適用（`UNMATCHED`）のreceiptを再評価することを書いた（`SPEC-120` §28.2・§28.3）。
- **追記（PR #165 のレビュー、2026-12-22）:** §39 に、復元後は §54 のrecoveryも止め、欠けた通知を `BLOCKED` として補完することを加えた（`SPEC-120` §25.2）。`REL-EML-010` 等の理由コードを §43 の `EML_PROVIDER_RESULT_UNRESOLVED` に揃えた。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-22）:** §39 に、Business DBの復元後はEmail Workerを止めたまま `CLOSED` 以外のJobを `BLOCKED` + Caseにすることを書いた（`SPEC-120` §25.2）。
- **追記（PR #165 のレビュー、2026-12-22）:** `REL-EML-010` に、`BLOCKED` の後に照合されたeventを自動で適用しないことを書いた（`SPEC-120` §28.3、G-d6）。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-22）:** `SPEC-120` がWebhookのreceiptをeventごとにし、`provider_correlation_key` を保存するようにしたため、`REL-WHK-008` の収束先と、`REL-WHK-009` の再照合に使う値を書いた（`SPEC-120` §28.1、§28.2、§41）。
- **追記（PR #165 のレビュー、2026-12-23）:** §52 に、`RESTORE_UNVERIFIED` のJobのcancelにも `restore_unsent_confirmed: true` が要ることと、確かめられない場合の扱いを書いた（`SPEC-120` §25.2・§34.2）。
- **追記（PR #165 のレビュー、2026-12-23）:** `REL-EML-009` に、22時間の期限の処理をprobeの回数と切り離し、期限の時刻を必ず予定に入れることを加えた（`SPEC-120` §30）。
- **追記（PR #165 のレビュー、2026-12-23）:** `REL-EML-001` を、`UNKNOWN_RESULT` のJobをclaimせずにprobeで照合する形に改め、`REL-EML-003` に、markerを記録する前のclaimの所有権の確認を加えた（`SPEC-120` §30・§31.2）。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-23）:** §39 と §52 に、Business DBの復元後のJobを `RESTORE_UNVERIFIED` とし、そのretryに `restore_unsent_confirmed: true` を必須とすることを書いた（`SPEC-120` §25.2・`API-ADM-EML-004`）。
- **追記（PR #165 のレビュー、2026-12-23）:** §39 に、復元したDBのresult `PREPARED` のAttemptを `UNKNOWN` にすることを、`REL-EML-010` に、22時間を過ぎて `BLOCKED` にする前に照合されたeventも適用しないことを書いた（`SPEC-120` §25.2・§28.3）。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-23）:** G-d6を変え、§53 のTriggerと `REL-EML-010` に、result `UNKNOWN` のAttemptが残る `BLOCKED` のJobを、Administratorが `API-ADM-REC-006` を明示的に実行したときだけ照合して `SENT` / `CLOSED` へ進めることを加えた（`SPEC-110` `API-ADM-REC-006`、`SPEC-120` §28.3）。Caseは本operationで変えず、`API-ADM-REC-007` のpost-verificationでresolveする。
- **追記（PR #165 のレビュー）:** §53 のTriggerを、`API-ADM-REC-006` のprecondition（Job `UNKNOWN_RESULT`）と `REL-EML-010` に合わせ、22時間以内の操作と、22時間後の `BLOCKED` + Caseに分けて書いた（G-d6）。
- **残作業:** ZeptoMailのrate limit応答の形は `SPEC-120` §56 の `OPEN-MAIL-3` で確定する。実装はL3-1a・L3-1b・L3-2で行う。

### UCR-110-022（SPEC-110起票）

- **Status:** `INCORPORATED`（`SPEC-150 v2.8.0`、`SPEC-110 v2.23.0`。プロジェクト所有者の決定、2026-12-12。workerの確定の条件はレビューの指摘により2026-12-13に追加。`SPEC-000` §8）
- 対象: `SPEC-150`（§26 `REL-WHK-004`）
- 内容: Stripe WebhookのReceiptの結果の確定を、Webhook requestでも §27 の内部retryと §42 の照合workerでも、処理の始めに得た `processing_state` と `updated_at` を条件とする条件付き更新で行い、0行ならDomainの変更をROLLBACKしてReceiptを変えないこととした。workerが古い失敗の結果を保存して、再受信が確定した `PROCESSED` を `FAILED_RETRYABLE` へ戻すことを防ぐ。条件付き更新の文とHTTP応答は `SPEC-110` §32 手順16・§32.2 が正であり、要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-022` に記録した。§27 のretryの間隔・回数、§42 のcadenceは変えない。
- **残作業:** 実装（Webhook handler、内部retry、照合worker）は後続のPRで行う。

---

## 68. 最終確認

本仕様は次を意図的に行っていない。

- System Boundaryの変更
- Browser / React SPAからBusiness Databaseへの直接更新
- Domain State追加
- Payment / Refund / QR / Notification state machineの再定義
- Provider Result Unknownの成功扱い
- unknown Checkoutで別idempotency key発行
- unknown Refundでduplicate Refund発行
- Webhook signature validation skip
- Ticket / Check-in / Handoff重複成立
- Karaoke sold Slotの再販売
- Notification retryによる元Business Transaction retry
- ZeptoMail Unknown Resultでの再送（新Provider Correlation Keyを含む）
- Security Fail Closedの弱化
- `recovery.exception.execute`のgeneric bypass化
- `UCR-130-005`の反映済み仮定（`DEFERRED_NONBLOCKING`、index先取りなし）
- Audit Event schema / metric / alert taxonomyの先取り
