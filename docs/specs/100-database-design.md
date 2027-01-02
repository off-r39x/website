---
spec_id: SPEC-100
title: Database Design
version: 2.20.0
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
related_specs:
  - SPEC-050
  - SPEC-110
  - SPEC-120
  - SPEC-130
  - SPEC-140
  - SPEC-150
  - SPEC-160
  - SPEC-170
  - SPEC-180
  - SPEC-200
---

# 100 Database Design

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるBusiness Databaseの物理設計を定義する。

Business Databaseは `SPEC-010` のとおり **Neon PostgreSQL** とし、Hono APIがDrizzle ORM / `pg` を介して業務更新を行う。本書は `SPEC-030` のDomain Entity / State / Cardinality、`SPEC-060` のAuthentication / Authorization、`SPEC-070` のOrder / Payment / Refund、`SPEC-080` のTicket / QR / Check-in、`SPEC-090` のKaraoke Slot / Hold / Reservationを変更せず、PostgreSQL table、column、type、PK、FK、UNIQUE、CHECK、EXCLUDE、Index、transaction、lock、migrationへ具体化する。

本書はDatabase physical designのCanonical Ownerである。API endpoint、HTTP status、Email lifecycle、Admin / Staff画面、Security Control全般、Recovery Runbook、Audit Event taxonomy、Test case、Deployment環境は各下流Canonical Ownerへ委譲する。

本書はMVP、Step1、Step2等の実装段階でschemaを分断しない。長期運用される完成システムを対象とする。

---

## 2. 依存仕様と優先解釈

本書は次へ直接依存する。

- `SPEC-000`: Canonical Owner、`depends_on`、Upstream Change Request、未決定事項の決定規則
- `SPEC-010`: Neon PostgreSQL / Hono API / Neon Auth / StripeのSystem Boundary、System of Record、`INV-010-01〜10`
- `SPEC-020`: `FR-AUTH-*`, `FR-TKT-*`, `FR-KRK-*`, `FR-GDS-*`, `FR-MYP-*`, `FR-ADM-*`, `FR-STF-*`, `FR-XFN-*`
- `SPEC-030`: Domain Entity、State Machine、Cardinality、`BR-*`, `DI-030-001〜012`
- `SPEC-060`: Auth Subject ↔ Business Profile、Role Assignment、Ownership / Role authorization、`AR-*`
- `SPEC-070`: Order / Checkout / Payment Binding / Webhook / Refund / idempotency、`PAY-*`
- `SPEC-080`: Ticket / QR Token / Check-in / single-use / cancellation、`TQR-*`
- `SPEC-090`: Karaoke Exclusive Scope / Slot / Hold / Reservation / cancellation / time predicate、`KRK-*`

`SPEC-050` はPublic Reference、Owner-safe lookup、Karaoke日付 / 1時間bucket、Mypage query patternを理解する関連仕様とする。本書はPage / Route自体を定義しない。

上流State、Business Rule、期限、QR Payload、Role、CapabilityをDB都合で変更してはならない。

---

## 3. Canonical Database Terms

| Term | 本書での意味 |
|---|---|
| Internal ID | DB内部のjoin / FKに使用する非公開識別子。`bigint GENERATED ALWAYS AS IDENTITY` |
| Public Reference | Browser / API境界でEntityを参照するための推測困難なUUID。Authorization credentialではない |
| Business Schema | 本システムが所有するPostgreSQL schema `app` |
| Auth Subject | Neon Auth Identityを一意に参照するUUID。Business DatabaseはCredentialを保持しない |
| Business Cause Key | retryで同一Business operationを識別する、業務効果の重複防止用の永続key |
| Historical Row | financial / entitlement / payment / check-in / role history等、通常運用でhard deleteしないrow |
| Current-state Row | 現在Stateを保持し、条件付きUPDATEで遷移させるrow |
| Constraint Fallback | API validation / row lockが漏れた場合でもcritical invariantを破らせないDB constraint |
| Owner-safe Query | Public Referenceだけでなくverified Business Profileとのrelationを同一query条件へ含める参照 |

---

# Part I — Database Architecture

## 4. Database authority

**DB-ARC-001:** Business DatabaseはNeon PostgreSQLである。

**DB-ARC-002:** Browser / React SPAからBusiness Schemaを直接更新してはならない。業務更新主体はHono APIである。

**DB-ARC-003:** API validation / authorization / Domain validationとDB Constraintは相互代替ではない。APIはBusiness Ruleを評価し、DBはcritical invariantの最終防御を行う。

**DB-ARC-004:** Neon AuthはIdentity / CredentialのSystem of Recordであり、`app` / `auth_read`はPassword、password hash、refresh credential、Sessionその他Neon Auth内部Credentialを保存しない。Provider所有`neon_auth`は同一DB内に存在するが、本システムのBusiness Schemaではない。

**DB-ARC-005:** Stripeは外部Payment Authorityであり、`app` schemaはcard number、CVC、raw payment method secretを保存しない。

**DB-ARC-006:** DB transactionをStripe / ZeptoMail等のnetwork call中に長時間openしない。外部処理の結果不明はCheckout Attempt、Webhook Receipt、Refund Record等の追跡rowで表現し、Business ConfirmationだけをDB内atomic transactionとして成立させる。

Trace: `INV-010-01`, `INV-010-07〜10`, `BR-ORD-001〜010`, `PAY-CHK-*`, `PAY-CFM-*`.

## 5. PostgreSQL schema / naming

本システム所有tableは `app` schemaへ配置する。

```text
app.events
app.business_profiles
app.orders
app.karaoke_slots
...
```

`public` schemaへBusiness tableを作成しない。Neon管理の`neon_auth`へ本システムのmigrationでtableを追加・変更しない。認証内部tableをDrizzleの生成migrationの管理対象に含めない。

### 5.1 認証Directoryの限定読み取り

**DB-ARC-008:** 業務APIのcurrent Identity / Email確認とEmail Workerの宛先解決のため、deployment-managedな `auth_read.identity_directory` ビューだけを公開する。

| Column | Type | 意味 |
|---|---|---|
| `auth_subject` | uuid | Providerの安定したuser ID |
| `email` | text / nullable | Providerのcurrent primary Email |
| `email_verified` | boolean | そのcurrent Emailの確認済み状態 |

- 同一環境・同一DBのNeon管理user tableのID / Email / verified列のみを投影し、1 Subject最大1行とする。別のEmail cache / 同期tableを作らない。
- `security_barrier`付きの読み取り専用ビューとし、NOLOGIN owner `auth_directory_owner`へ元tableの必要3列だけのSELECTを付与する。runtimeへ元tableのSELECT、Session / account / verification / password tableへの権限を与えない。
- `app_api_runtime` / `app_email_runtime`だけへ `auth_read` のUSAGEと当該ビューのSELECTを許可する。PUBLIC、Browser、Recon Worker、backup reader、通常のincident readerへ付与しない。runtimeのINSERT / UPDATE / DELETE / DDL / GRANTは禁止する。
- migration / grant適用は専用deployment identityで行い、Provider-owned table / Credentialは変更しない。参照するProvider schema version・列・UUID形式・ビューのgrantをProvider contract / migration testで確認する。互換性を失った場合はFail Closedとし、全Auth schemaを読むfallbackを作らない。
- Directoryの0行はIdentity不存在、Email欠落・未確認はrecipient不可、DB読取不能は一時lookup failureとして `SPEC-060` / `SPEC-120` の既存分類へ接続する。financial historyをcascade削除しない。

これは必要3項目の限定読み取りであり、Neon AuthのSystem of Record / Session検証の再実装や、架空のservice-role Auth Admin APIを導入する契約ではない。

Naming convention:

- table: plural `snake_case`
- column: singular `snake_case`
- PK: `id`
- Public Reference: `public_ref`
- FK: `<entity>_id`
- timestamp: `*_at`
- calendar date: `*_date`
- boolean: `is_*`
- amount: `*_amount`
- quantity: `*_quantity`
- state: `state`

Constraint / index naming:

| Kind | Prefix | Example |
|---|---|---|
| Primary Key | `pk_` | `pk_orders` |
| Foreign Key | `fk_` | `fk_orders_customer_profile` |
| Unique Constraint | `uq_` | `uq_orders_public_ref` |
| Check Constraint | `ck_` | `ck_orders_state` |
| Exclusion Constraint | `ex_` | `ex_karaoke_slots_scope_occupancy` |
| Normal Index | `ix_` | `ix_orders_customer_created` |
| Unique Index / partial unique | `ux_` | `ux_karaoke_holds_slot_active` |

**DB-ARC-007:** Constraint / index名はmigrationで明示し、PostgreSQL自動命名へ依存しない。

## 6. PostgreSQL extensions

次をschema migrationで有効化する。

```sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;
```

- `pgcrypto`: `gen_random_uuid()` によるPublic Reference生成に使用する。
- `btree_gist`: Karaoke Slot exclusion constraintで `bigint =` と `tstzrange &&` を同一GiST constraintへ組み合わせる。

**DB-MIG-001:** `btree_gist` を利用できない環境へapplication-only overlap checkでfallbackしてはならない。Extensionが有効化できない場合はmigration failureとし、`SPEC-180` の環境要件として解消する。

---

# Part II — Common Physical Types

## 7. Primary Key / Public Reference

### 7.1 Internal ID

全主要Business tableのPKは次とする。

```sql
id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY
```

DrizzleではJavaScript `number` へ暗黙変換せず、`bigint` modeまたはlosslessなstring / BigInt mappingを使用する。

### 7.2 Public Reference

Browser / API境界で直接参照され得るEntityには次を持たせる。

```sql
public_ref uuid NOT NULL DEFAULT gen_random_uuid()
```

各tableで `UNIQUE(public_ref)` を付与する。UUIDは内部PKと別物であり、FKには原則Internal IDを使用する。

Public Referenceを持つ主要Entity:

- Event
- FAQ Item
- Announcement
- Business Profile
- Role Assignment
- Entry Ticket Offering
- Karaoke Sales Configuration
- Goods
- Order
- Checkout Attempt
- Karaoke Exclusive Scope
- Karaoke Slot
- Karaoke Hold
- Karaoke Reservation
- Entry Ticket
- Karaoke Ticket
- Goods Order Item
- Goods Handoff
- Consistency Review Case

Payment Binding、Webhook Receipt、QR Token等、Clientへ直接addressableにしないsupport rowはPublic Referenceを必須としない。

**DB-ID-001:** Public Referenceを知っていることだけではAuthorizationを成立させない。

**DB-ID-002:** Owner向けdetail queryは `public_ref` と `customer_profile_id / owner_profile_id` を同一Server-side query条件へ含めるか、同一transaction内でOwner relationを検証する。

**DB-ID-003:** Public ReferenceをFKとして多用せず、内部relationはInternal IDで構成する。

Trace: `BR-USR-001〜007`, `AR-OWN-001〜008`, `INV-010-08`.

## 8. Time / timezone

### 8.1 Absolute timestamp

業務上の瞬間を表すcolumnは `timestamp with time zone` (`timestamptz`) とする。

対象例:

- Event start / end
- Sales Period
- Order / payment timestamps
- Slot `usage_start`, `usage_end`, `cycle_end`
- Hold timestamps
- Check-in timestamps
- Refund timestamps

PostgreSQL session / Hono DB connection timezoneは `UTC` を使用する。`timestamptz`の値はabsolute instantとして扱い、表示時に `Asia/Tokyo` へ変換する。

### 8.2 Business calendar date

「何日」というcalendar date自体がDomain valueの場合は `date` を使う。absolute timestampを00:00 UTCへ変換してdateの代替にしない。

Karaokeの日付 / 1時間bucket queryではHono APIが `Asia/Tokyo` の対象日境界をUTC instantへ変換し、`usage_start >= :day_start AND usage_start < :day_end` でqueryする。DBへ冗長なUTC-derived `slot_date` を保存しない。

### 8.3 Business timezone

Eventは `business_timezone text NOT NULL DEFAULT 'Asia/Tokyo'` を持ち、現行仕様では:

```sql
CHECK (business_timezone = 'Asia/Tokyo')
```

とする。これは外部設定で任意timezoneへ変更可能にするためのfieldではなく、業務解釈を明示するためのphysical markerである。

### 8.4 Half-open interval

Sales Period、Karaoke usage、occupancy、check-in windowは上流どおり開始包含・終了非包含 `[start, end)` としてqueryする。

**DB-TIM-001:** `timestamp without time zone` をSales Period、Slot、Payment Deadline、Check-in成立時刻へ使用しない。

**DB-TIM-002:** `created_at` のdefaultは `transaction_timestamp()` とし、Client timestampを権威値にしない。

**DB-TIM-003:** mutable rowの `updated_at` はHono repositoryが同一UPDATE文で `transaction_timestamp()` へ更新する（`DB-TIM-004` の対象の表を除く。その表では `DB-TIM-004` の式で更新する）。Business logicを隠す汎用updated-at triggerは採用しない。

**DB-TIM-004:** `SPEC-110` がBodyに `expected_updated_at`（楽観的な前提条件）を定めるOperation（要求がそれを省略した場合を含む）が更新する表を、本規則の対象の表とする。現在は `app.events`（`API-ADM-CNT-002`）、`app.sponsor_logos`（`API-ADM-CNT-020` / `021`）、`app.goods`（`API-ADM-GDS-004`）、`app.goods_inventory`（`API-ADM-GDS-005`）、`app.entry_ticket_offerings`（`API-ADM-ENT-SALES-003`）、`app.karaoke_sales_configurations`（`API-ADM-KRK-SALES-003`）である。`SPEC-110` が他の表のOperationに `expected_updated_at` を定めた場合は、その表も対象になる。対象の表の行は、そのOperationに限らず、Business DBを更新するすべてのUPDATE文（HTTPのOperation、worker、照合、Recovery commandのいずれから実行するかを問わない。購入・Hold・解放・確定による `held_quantity` / `committed_quantity` の更新を含む）で、`DB-TIM-003` の同一UPDATE文の中で `updated_at` を `greatest(transaction_timestamp(), date_trunc('milliseconds', updated_at) + interval '1 millisecond')`（右辺の `updated_at` は更新前の値）へ更新する。これにより、行の `updated_at` は更新のたびに、millisecondへ切り捨てた表記でも前値より必ず大きくなり、前の値へ戻らない。同じtimestampで別の変更を識別不能にしない（`SPEC-110` §47.1）。`expected_updated_at` との照合は、`date_trunc('milliseconds', updated_at)` と要求の値（`SPEC-110` §10 の形式のinstant）の一致で行う。列はmicrosecondの精度のまま保存し、millisecondへ丸めて保存しない。行をUPDATEしない場合は `updated_at` を進めない。対象の表の `expected_updated_at` を照合するOperationを含むartifactは、その環境（`SPEC-180` §45.1・§45.2）で稼働中の旧artifactのprocess（API、Email Worker、Reconciliation Worker）と、rollback先になりうるartifactが、すべて対象の表を本規則の式で更新する（または対象の表を更新しない）場合にだけdeployする。`SPEC-180` §45.2 手順8〜10の間は旧API・旧Workerが新APIと並んで稼働するため、旧artifactの文が `transaction_timestamp()` を書くと、`updated_at` のmillisecondの表記が前の値へ戻り、古い値を持つ管理者の要求が一致して他の変更を上書きしうる。この条件を満たさない環境では、先に本規則の式で更新する版をreleaseし、そのreleaseが受け入れられ、旧artifactのprocessがすべて停止した（その接続のtransactionが終わった）後に、照合するOperationを含む版をreleaseする。照合するOperationを含む版をreleaseした環境では、本規則の式で更新しないartifactへrollbackしない（`SPEC-180` `INF-RBK-002` のforward-fixまたはcompatible intermediate artifactを使う）（`UCR-100-007`）。

Trace: `BR-XFN-001〜004`, `KRK-TIM-*`, `KRK-CHK-*`.

## 9. Money / currency / quantity

Money:

- amount: `bigint`
- currency: `text`
- floating pointは禁止

Canonical CHECK:

```sql
CHECK (unit_amount >= 0)
CHECK (total_amount >= 0)
CHECK (currency = upper(currency))
CHECK (currency ~ '^[A-Z]{3}$')
```

Purchase quantity / capacity / inventoryは `integer` とする。

```sql
CHECK (quantity > 0)
CHECK (capacity >= 0)
CHECK (purchase_limit > 0)
```

Order Itemの `line_total_amount` は:

```sql
GENERATED ALWAYS AS (unit_amount * quantity::bigint) STORED
```

とする。

**DB-MNY-001:** Order totalはHono APIがtransaction内でOrder Itemのgenerated line totalを合計して保存し、Checkout生成前およびPayment Confirmation時に再照合する。

**DB-MNY-002:** Stripe `amount_total` / currencyは保存済みOrder snapshotとexact comparisonする。

**DB-MNY-003:** 金額の上限（`SPEC-030` `BR-SAL-011`。通貨によらず、通貨の最小単位で99,999,999以下）を、次の名前付きCHECKで守る（`UCR-030-006`）。既存の `>= 0` のCHECKは変えない。

```text
ck_entry_ticket_offerings_unit_amount_limit        (app.entry_ticket_offerings.unit_amount)
ck_karaoke_sales_configurations_unit_amount_limit  (app.karaoke_sales_configurations.unit_amount)
ck_goods_unit_amount_limit                         (app.goods.unit_amount)
ck_order_items_unit_amount_limit                   (app.order_items.unit_amount)
ck_order_items_line_total_amount_limit             (app.order_items.line_total_amount)
ck_orders_total_amount_limit                       (app.orders.total_amount)

  <column> <= 99999999
```

単価が金額の上限以下であれば、数量が `integer` の上限（2,147,483,647）でも、`line_total_amount` の式 `unit_amount * quantity::bigint` は約2.15×10^17で `bigint` の範囲に収まり、generated columnの計算はoverflowしない。Orderの合計はOrder Itemの小計の和であり、Itemの数と数量によっては中間値が `bigint` の範囲を超えうるため、Hono APIは合計を範囲を超えない整数演算（ECMAScriptの `BigInt`、PostgreSQLの `numeric` など）で求め、金額の上限と比べてから保存する（`DB-MNY-001`）。合計が上限を超える場合の応答は `SPEC-110` §28 が定める。金額の上限はJavaScriptの安全な整数の上限（2^53 − 1）より小さく、上限を満たす値は `Number` で正確に表せる。DBの型（`bigint`）とAPIのwireの表現（`SPEC-110` §11 のdecimal string）は変えない。CHECKは最後の防御であり、違反の `23514` を利用者の入力の誤りへ変換しない（`SPEC-110` §50）。Stripeから受け取った金額の列（`app.payment_bindings` の `amount_total` など）には本CHECKを置かない（Orderの合計との不一致は `DB-MNY-002`、`SPEC-070` `PAY-ORD-009` で扱う）。既存の行がある環境へは §61 の手順で追加し、検証付きで有効にする（`NOT VALID` のまま残さない）。違反する行が1行でもあればmigrationを失敗させてdeploymentを止め、金額を補正せず、Order Item SnapshotとOrderの合計を変更しない（`BR-SAL-002`、`SPEC-070` `PAY-ORD-008`）。違反する行を持つOrderのための新しいState・Operation・回復手順は追加しない。Productionでは本migrationより前に販売設定・Orderの行を作らない（本改訂の時点でProductionは稼働していない）ことを前提とし、合成データだけを持つ環境（development・staging・test）で違反する行がある場合は、そのDBを作り直して解消する。この前提が成り立たない場合（Productionに本migrationより前の行がある場合）は、別の仕様変更で扱う。

Trace: `BR-SAL-001〜002`, `BR-SAL-011`, `BR-ORD-003`, `DI-030-011`, `PAY-ORD-005〜009`.

## 10. State representation

PostgreSQL native enumは採用しない。Stateは `text NOT NULL` + named `CHECK` constraintで表現する。

採用理由:

1. 上流State名をそのまま保存できる。
2. enum value削除・renameに伴うmigration難度を避ける。
3. expand / contract migrationを行いやすい。
4. Drizzle側はTypeScript literal union、DB側はCHECKで二重に制約できる。

**DB-STA-001:** 上流に存在しないDomain StateをDB enum代替として追加してはならない。

**DB-STA-002:** DB CHECKは「許可値」を守る。状態遷移自体はHono serviceが `UPDATE ... WHERE state = :expected` のconditional updateで守り、state transition triggerへBusiness Logicを隠さない。

Processing support tableにDomain Stateではない物理結果分類を置く場合、本書で明示的に「processing result」と分類し、Order / Ticket等のDomain Stateと混同しない。

---

# Part III — Foreign Key / Retention Policy

## 11. Foreign Key policy

原則:

- `ON UPDATE NO ACTION`
- historical / financial / entitlement relationは `ON DELETE RESTRICT` または既定の `NO ACTION`
- Business Profile削除を理由にOrder / Ticket / Reservation / Payment / Check-inへ`CASCADE DELETE`しない
- Event削除を理由に販売 / Order historyへcascadeしない

**DB-FK-001:** Internal PKは通常更新しない。

**DB-FK-002:** confirmed financial / entitlement / check-in historyへ到達するFKはcascade deleteを使用しない。

**DB-FK-003:** account privacy対応が必要な場合も、history rowをcascade deleteするのではなく、後続Security / Audit / Recovery仕様に従う匿名化またはidentity detachを追加migrationで行える構造とする。

## 12. Hard delete policy

通常業務でhard deleteを許可しないEntity:

- Business Profile
- Role Assignment history
- Order / Order Item
- Entry / Goods Allocation
- Checkout Attempt
- Payment Binding
- processed Webhook Receipt
- Refund Record
- Entry Ticket / Karaoke Ticket
- Karaoke Slot / Hold / Reservation
- QR Token history
- Entry / Karaoke Check-in
- Goods Order Item / Goods Handoff
- Notification Request
- Consistency Review Case

Event / FAQ / Announcementも通常運用ではstate (`DRAFT` / `PUBLISHED` / `ARCHIVED`) によって管理し、hard deleteを通常操作として提供しない。

**DB-FK-004:** Migration / test fixture cleanup等の管理外手順を除き、Business APIは上記tableへDELETEを発行しない。

---

# Part IV — Table Design

## 13. Public / Event tables

### 13.1 `app.events`

Purpose: Event rootと公開上の外部事実を保持する。

| Column | Type | Null | Default / Rule |
|---|---|---:|---|
| `id` | bigint identity | No | PK |
| `public_ref` | uuid | No | `gen_random_uuid()`, UNIQUE |
| `name` | text | No | non-empty（`ck_events_name`）、CR・LFを含まない（`ck_events_name_single_line`） |
| `summary` | text | Yes | - |
| `starts_at` | timestamptz | Yes | 外部事実未確定を許容 |
| `ends_at` | timestamptz | Yes | `starts_at < ends_at` when both set |
| `business_timezone` | text | No | `Asia/Tokyo` only |
| `venue_name` | text | Yes | - |
| `venue_details` | text | Yes | - |
| `access_information` | text | Yes | - |
| `participant_notices` | text | Yes | - |
| `created_at` | timestamptz | No | `transaction_timestamp()` |
| `updated_at` | timestamptz | No | `transaction_timestamp()` |

Indexes: `uq_events_public_ref`.

`name` のCHECK（`UCR-030-008`）: `ck_events_name`（`char_length(name) > 0`）に加え、`SPEC-030` `BR-EVT-006` を次の名前付きCHECKで守る。

```text
ck_events_name_single_line  (name)

  name !~ '[\u000a\u000d]'
```

正規表現の範囲はLF（U+000A）とCR（U+000D）だけであり、ほかの文字（`Cc` のほかの文字、U+0085、U+2028、U+2029など）、前後の空白、長さは本CHECKで制限しない。`ck_events_name` の定義は変えず、別のCHECKとして足す（既存のCHECKの定義の変更は、前のrelease相当のartifactのreadinessの許容範囲の外になる。`SPEC-180` `INF-HLT-006`）。CHECKは検証付きで追加し（`NOT VALID` のまま残さない）、違反する既存の行が1行でもあればmigrationを失敗させてdeploymentを止め、行を自動で補正しない（§61、`UCR-030-005` と同じ扱い）。入口の検証は `SPEC-110` `API-ADM-CNT-002` と §13.5 の初期データの投入（`DB-SEED-003`）が行い、本CHECKは最後の防御とする。

Delete: normal hard delete禁止。

Trace: `FR-PUB-001〜004`, `FR-PUB-011`, `BR-EVT-001〜004`, `BR-EVT-006`, `UCR-030-008`.

### 13.2 `app.faq_items`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `event_id bigint NOT NULL FK -> events(id) ON DELETE RESTRICT`
- `question text NOT NULL`
- `answer text NOT NULL`
- `state text NOT NULL CHECK IN ('DRAFT','PUBLISHED','ARCHIVED')`
- `sort_order integer NOT NULL DEFAULT 0`
- `published_at timestamptz NULL`
- `created_at`, `updated_at timestamptz NOT NULL`

Index: `ix_faq_items_event_state_sort(event_id, state, sort_order)`.

### 13.3 `app.announcements`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `event_id bigint NOT NULL FK`
- `title text NOT NULL`
- `body text NOT NULL`
- `state text NOT NULL CHECK IN ('DRAFT','PUBLISHED','ARCHIVED')`
- `published_at timestamptz NULL`
- `created_at`, `updated_at`

Index: `ix_announcements_event_state_published(event_id, state, published_at DESC)`.

**DB-SAL-001:** Public queryは `PUBLISHED` のみ返し、DRAFT / ARCHIVEDをClient filterへ委譲しない。

### 13.4 `app.sponsor_logos`

| Column | Type / constraint |
|---|---|
| `id` | bigint identity PK |
| `public_ref` | uuid NOT NULL UNIQUE |
| `event_id` | bigint NOT NULL FK → events(id) ON DELETE RESTRICT |
| `display_name` | text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200) |
| `image_url` | text NOT NULL CHECK (char_length(image_url) BETWEEN 1 AND 2048) |
| `link_url` | text NULL CHECK (link_url IS NULL OR char_length(link_url) BETWEEN 1 AND 2048) |
| `sort_order` | integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0) |
| `state` | text NOT NULL DEFAULT 'DRAFT' CHECK IN ('DRAFT','PUBLISHED','ARCHIVED') |
| `published_at` | timestamptz NULL |
| `created_at`, `updated_at` | timestamptz NOT NULL |

Index: `ix_sponsor_logos_event_state_sort(event_id, state, sort_order, public_ref)`。公開順は `sort_order ASC, public_ref ASC`。通常hard deleteは禁止し、§13.2／13.3と同じPublication Stateで運用する。`PUBLISHED` は `published_at IS NOT NULL` をCHECKで要求する。

**DB-SAL-002:** URLは外部HTTPSの参照のみとし、形式・許可originの検証は `SPEC-140` と `SPEC-110` のcreate/update/publicationで行う。画像upload／server fetchは行わない。公開queryは `PUBLISHED` のみを返す。Profileの任意 `display_name` と異なり、Logoの表示名称は必須とする。Trace: `FR-PUB-011,015`, `FR-ADM-018`, `BR-EVT-005`。

### 13.5 初期データ

`UCR-180-001`、`UCR-180-007`。Business API（`SPEC-110`）には、Event、Entry Ticket Offering、Goods、Karaoke Sales Configuration、Exclusive Scopeの作成Operationがなく、追加しない。これらの最初の行は、`SPEC-180 §45.3` の専用の運用コマンドだけが作る。Karaoke Slotには作成Operation（`API-ADM-KRK-003`）があるが、本節のコマンドは、同じ実行で作るExclusive Scopeに対してだけSlotを作る（`SPEC-090` `KRK-GEN-001` の例外）。FAQ・Announcement・Sponsor Logoは既存の作成Operationで作るため、本節の対象外である。

本節の「当該Event」は、`app.events` の1件（既存の行、または同じ実行で作る行）とする。

| 対象 | 作成する条件 | 入力する項目 | 作成時に固定する値 |
|---|---|---|---|
| `app.events` | 行が0件 | `name`, `summary`, `starts_at`, `ends_at`, `venue_name`, `venue_details`, `access_information`, `participant_notices` | `business_timezone = 'Asia/Tokyo'` |
| `app.entry_ticket_offerings` | 当該Eventに紐づく行が0件 | 1件以上。各件は `name`, `description`, `unit_amount`, `currency`, `sales_starts_at`, `sales_ends_at`, `sales_capacity`, `purchase_limit`, `checkin_opens_at`, `checkin_closes_at` | `sale_control_state = 'SUSPENDED'`, `held_quantity = 0`, `committed_quantity = 0` |
| `app.goods`（`app.goods_inventory` を含む） | 当該Eventに紐づく行が0件、かつ入力 `goods` が `null` でない | 1件以上。各件は `name`, `description`, `unit_amount`, `currency`, `sales_starts_at`, `sales_ends_at`, `purchase_limit` | `sale_control_state = 'SUSPENDED'`。Goods 1件ごとに、同じtransactionでInventoryを1行作り（`DB-GDS-001`）、`saleable_capacity = 0`, `held_quantity = 0`, `committed_quantity = 0` とする |
| `app.karaoke_sales_configurations` | 当該Eventに紐づく行が0件、かつ入力 `karaoke` が `null` でない | 1件。`name`, `unit_amount`, `currency`, `sales_starts_at`, `sales_ends_at`, `purchase_limit` | `sale_control_state = 'SUSPENDED'`, `standard_usage_minutes = 15`, `standard_maintenance_minutes = 5` |
| `app.karaoke_exclusive_scopes` | 当該Eventに紐づく行が0件、かつ入力 `karaoke` が `null` でない | 1件以上。各件は `name`, `sort_order` | なし |
| `app.karaoke_slots` | 同じ実行でExclusive Scopeを作る（既存のScopeには作らない） | 全Scopeに共通のwindowの配列（1件以上）。各件は `window_start`, `window_end` | `state = 'AVAILABLE'`。3時刻は `SPEC-090 §8.2` の標準algorithm（利用15分・整備5分）による。`exclusive_scope_id` は同じ実行で作るScope、`sales_configuration_id` は当該Eventの唯一のKaraoke Sales Configuration（既存の行、または同じ実行で作る行）、`generation_cause_key` はこの実行の `operation_execution_id`、`generation_candidate_no` はScopeごとに候補を `usage_start` の昇順に並べた0始まりの番号とする |

対象を増やす場合は、上流仕様の変更として本表へ行を追加し、同じ規則（`DB-SEED-001〜007`）に従い、`SPEC-180` `INF-SEED-003` と `SPEC-160` `OBS-AUD-014`・§37 の対象も同時に改訂する。

**DB-SEED-001:** 作成は「対象が0件のときだけ」とし、対象ごとに独立に判定する。

- Eventは、0件なら作り、1件なら何もせず、2件以上ならコマンドを失敗させる（`SPEC-110` `API-RLC-007` の「Eventは1件だけ」の前提が崩れており、どの行を採るか判断しない）。
- Entry Ticket Offering、Goods、Exclusive Scopeは、当該Eventに紐づく行が0件なら入力の件数を作り、1件以上あれば何もしない。
- Karaoke Sales Configurationは、当該Eventに紐づく行が0件なら1件作り、1件なら何もせず、2件以上なら入力の値・`null` にかかわらずコマンドを失敗させる（Slotが参照する行を判断しない）。
- 当該EventのExclusive Scopeのうち、Karaoke Slotが0件のScopeが1件でもあれば、入力の値・`null` にかかわらずコマンドを失敗させる。Exclusive Scopeは本節のコマンドだけが作り、同じtransactionでSlotを1件以上作り、Slotを削除するOperationもないため、この状態は本節の外の経路（手作業のSQLなど。`SPEC-180` `INF-SEED-001` が禁じる）でしか生じない。既存のScopeにSlotを補わず、`EXISTING` として成功にもしない（`SPEC-180` `INF-SEED-006`）。
- Karaoke Slotは、同じ実行でExclusive Scopeを作るときだけ、作るScopeごとに作る。既存のScopeにはSlotを作らない。
- 保留: 入力 `goods` が `null` なら、Goodsが0件でも作らない。入力 `karaoke` が `null` なら、Karaoke Sales Configuration・Exclusive Scope・Slotを、0件でも作らない（Slotは同じ実行で作るScopeにだけ作るため、3つをまとめて保留する）。Eventと Entry Ticket Offeringは保留できない。
- 行がある対象は、入力の値・`null` にかかわらず何もしない。`null` によって既存の行を削除せず、入力の値が変わっても既存の行を更新しない。足りない分を補わず、既存の行を更新・削除しない。運用で変更した値（`API-ADM-CNT-002`、`API-ADM-ENT-SALES-003`）を、再実行で巻き戻さない。
- 対象ごとの状態: 作った対象は `CREATED`、行が1件以上あって何もしない対象は `EXISTING`、行が0件で保留により作らない対象は `DEFERRED` とする。Karaoke Slotの状態は、同じ実行のExclusive Scopeの状態と同じとする。状態は `SPEC-180` `INF-SEED-005` の出力に含める。

**DB-SEED-002:** 判定と作成は、1つのDB transactionで行い、`pg_advisory_xact_lock(hashtext('app:initial-data-seed'))` で同時実行を直列化する。lockは、件数の判定（SELECT）より前に取得する。検証に失敗した場合は、全体をrollbackし、一部の行だけを残さない。DB commitの結果が不明な場合（COMMIT送信後、acknowledgement受領前の接続断。`SPEC-150` `REL-DB-006`）は、blind再INSERTをせず、新しい接続で再照合する（`SPEC-150 §20` のUnknown DB commitと同じ）。再照合は1つのDB transactionで行い、同じ `pg_advisory_xact_lock(hashtext('app:initial-data-seed'))` を取得してから、SELECTする（READ COMMITTEDでは、元のtransactionがCOMMITを処理している間は、その行とAudit Eventが見えないため。元の接続がlockを保持している間は、lockの取得が待たされ、元のtransactionの終了後にcommit済みの行とAudit Eventを確認できる）。lockの取得は、`REL-DB-001` のtimeout・retry budget内で待ち、超過した場合は(4)とする。照合の基準は、結果不明になった実行が作る予定だった行（その実行で `CREATED` になる予定だった対象の行）とする。Eventを作る実行はEvent、Offeringを作る実行は当該EventのOffering、Goodsを作る実行は当該EventのGoodsとそのInventory、Karaoke Sales Configurationを作る実行は当該EventのKaraoke Sales Configuration、Exclusive Scopeを作る実行は当該EventのScopeとそのSlotを基準とする（例: Event既存でOfferingだけを作る実行はそのEventに紐づくOffering）。既存のEventだけ、およびその実行で `EXISTING`・`DEFERRED` になる予定だった対象の行だけでは、成功の根拠にしない。(1) この実行の `operation_execution_id` を持つAudit Event（`SPEC-160` `OBS-AUD-014`）があれば、commit済みと判断して `CREATED` とする。(2) この実行のAudit Eventがなく、作る予定だった行が揃っていれば、他の実行が作成済みであり、`NOOP` とする。(3) この実行のAudit Eventがなく、作る予定だった行が揃っていなければ、未commitと確認できたので、`REL-DB-001` のretry budget内で、判定から同じ手順を再試行する（作る予定だった行の一部だけが存在する状態は、この実行のtransactionでは作られない。`DB-SEED-001` に従って判定する）。(4) 再照合ができない場合（接続できない、lockの待ちが超過した）は `UNKNOWN_RESULT` とし（`SPEC-180` `INF-SEED-004`）、commit済みである可能性がある行とAudit Eventを削除・修復せずに残す。外部呼出しを行わない。既存の行を更新しないため、§47のlock順序へ影響しない。

**DB-SEED-003:** 入力のtop-level keyは `event`、`entry_ticket_offerings`、`goods`、`karaoke` の4つとし、常に必須とする。`event` はobject、`entry_ticket_offerings` と `goods` は配列、`karaoke` はkey `sales_configuration`（object）、`exclusive_scopes`（配列）、`slot_windows`（配列）の3つを持つobjectとする。`goods` と `karaoke` だけは、値に `null`（保留。`DB-SEED-001`）を書ける。`event` と `entry_ticket_offerings` の `null` は拒否する。作成の候補（行が0件の対象。Karaoke Slotは含めない）があるときだけ、入力を読んで全体をstrictに検証する（`SPEC-180` `INF-SEED-004`）。候補がなければ入力を要求せず `NOOP` とし、候補があるのに入力が未設定または不正なときは、候補がすべて保留の場合も含めて `FAILED` とする（保留かどうかも入力で決まるため）。keyの欠落と未知のkeyを拒否し、§13.1・§15のCHECKと同じ条件（`starts_at < ends_at`、`sales_starts_at < sales_ends_at`、`checkin_opens_at < checkin_closes_at`、`unit_amount >= 0`、`currency` が大文字3文字、`sales_capacity >= 0`、`purchase_limit > 0` など）をコマンドで検証したうえで、DBのCHECKを最後の防御とする。入力のEntry Ticket Offering、Goods、Karaoke Sales Configurationの `unit_amount` は、`SPEC-030` `BR-SAL-011` の金額の上限（99,999,999以下）も検証し（`DB-MNY-003`、`UCR-030-006`）、上限を超える値は切り詰めずに、他の検証の失敗と同じく `FAILED` とし、全体をrollbackする。入力のEntry Ticket Offering、Goods、Karaoke Sales Configurationの `name` は、ECMAScript `String.prototype.trim()` 相当で前後の空白を除いてから、`SPEC-030` `BR-SAL-010` の規則（空でない、well-formed、1〜200 Unicode code points、`Cc` を含まない）で検証し、作成する行にはtrim後の値を保存する（`DB-SAL-003`、`UCR-030-005`）。反する値（空白だけの値を含む）は、切り詰め・置換・除去で補正せず、他の検証の失敗と同じく `FAILED` とし、全体をrollbackする。EventとExclusive Scopeの `name` は本規則の対象外であり、§13.1・§27 の条件だけで検証する。入力のEventの `name` は、§13.1 のとおり、空でないことに加えて、CR（U+000D）・LF（U+000A）を含まないことも検証し（`SPEC-030` `BR-EVT-006`、`UCR-030-008`）、反する値は除去・置換で補正せず、他の検証の失敗と同じく `FAILED` とし、全体をrollbackする。Eventの `name` はtrimしない。販売設定の `currency` は、次も検証する（`SPEC-030` `BR-SAL-009`、`UCR-030-002`）。(a) 入力のEntry Ticket Offering、Goods、Karaoke Sales Configuration（保留の `null` の対象を除く。`EXISTING` となる対象の入力を含む）の `currency` が1種類であること。(b) 作成する販売設定がある場合、その `currency` が、当該Eventの既存のEntry Ticket Offering、Goods、Karaoke Sales Configurationの `currency` と同じであること（既存の行は、件数の判定と同じlockの後に読む。当該Eventの既存の販売設定が0件の場合は比べる相手がないので、(b) を満たすものとする。既存の販売設定の `currency` が既に2種類以上ある場合は、この条件を満たさない）。(a)・(b) に反する場合は、他の検証の失敗と同じく `FAILED` とし、全体をrollbackする（`SPEC-180` `INF-SEED-004`）。作成する販売設定がない場合（販売設定の対象がすべて `EXISTING`・`DEFERRED`）は、(b) を検証しない。この検証のために列・制約を追加しない（`DB-SEED-007`）。Exclusive Scopeの `sort_order` はDBのDEFAULTに頼らず、入力で必須とする。Karaoke Slotのwindowは次を検証する。(1) `window_start < window_end`。windowの開始を丸めない（`SPEC-090` `KRK-GEN-003`）。(2) 各windowが `SPEC-090 §8.2` の候補を1件以上作ること（`window_end` を越える最終cycleは作らない。`KRK-GEN-002`）。(3) 異なるwindowから作る候補のOccupancy Interval `[usage_start, cycle_end)` が重ならないこと（接するのは可。`DB-KRK-002`）。(4) 1回の実行で作るSlotの総数（作るScopeごとの候補数の合計）が1,000件以下であること（transactionの期限（`SPEC-150 §9`）内に収めるため）。同じScopeでのOccupancy Intervalの重なりはコマンドで先に拒否し、排他制約 `ex_karaoke_slots_scope_occupancy`（§28.1）を最後の防御とする。ID（親のIDを含む）、`public_ref`、counter（Goods Inventoryの `saleable_capacity` を含む）、`created_at` / `updated_at`、`business_timezone`、`sale_control_state`、`standard_usage_minutes` / `standard_maintenance_minutes`、Karaoke Slotの `state`・3時刻・`generation_cause_key`・`generation_candidate_no` は入力として受け取らない。`public_ref` はDBが生成する。未設定の項目へ推測値を入れず、nullableな項目は入力になければ `NULL` のままとする（`BR-EVT-001`）。

**DB-SEED-004:** Entry Ticket Offering、Goods、Karaoke Sales Configurationは常に `SUSPENDED` で作り、Goods Inventoryは `saleable_capacity = 0` で作る。Entry Ticket Offeringの販売の開始は、既存の `API-ADM-ENT-SALES-003` による `sale_control_state` の変更で行う。Karaoke Slotは `AVAILABLE` で作る（`SPEC-090 §8.3`、`KRK-GEN-004`）。Slotの `AVAILABLE` は購入できることを意味せず、購入の可否は販売設定を含むavailability predicateで決まる（`SPEC-090 §9`）。

**DB-SEED-005:** 作成した行ごとに、`SPEC-160 §37` のAudit Eventを同じtransactionで記録する。Goods Inventoryは別のAudit Eventを作らず、親のGoodsのAudit Eventに含める（`SPEC-160` `OBS-AUD-014`）。Audit Eventの挿入に失敗した場合は、投入全体をrollbackする。

**DB-SEED-006:** 実在の会場名・日時・価格・個人情報を、仕様・source・test fixture・migrationへ置かない。リポジトリに置く入力の見本は合成値だけとする（`SPEC-180 INF-SEED-002`）。

**DB-SEED-007:** 本節は、新しい列・制約・Index・Operation・Capability・Stateを追加しない。「Eventは高々1件」はDB制約ではなく、`DB-SEED-001` の事前条件と `API-RLC-007` の前提で守る。DB制約として強制する場合は、別の仕様変更とする。Karaoke Sales Configurationが当該Eventに2件以上ある場合と、Slotが0件のExclusive Scopeがある場合の失敗（`DB-SEED-001`）も同様に、DB制約を追加しない。

Trace: `FR-PUB-001〜004`, `FR-PUB-007〜009`, `FR-ADM-014`, `BR-EVT-001`, `BR-EVT-006`, `BR-SAL-001`, `BR-SAL-009`, `DB-GDS-001`, `KRK-GEN-001`, `UCR-180-001`, `UCR-180-007`, `UCR-030-002`, `UCR-030-008`.

---

## 14. Identity / Authorization tables

### 14.1 `app.business_profiles`

Purpose: Neon Auth IdentityとBusiness Database上の本人 / Ownerの1:1対応。

| Column | Type | Null | Rule |
|---|---|---:|---|
| `id` | bigint identity | No | PK |
| `public_ref` | uuid | No | UNIQUE |
| `auth_subject` | uuid | No | UNIQUE |
| `display_name` | text | Yes | CHECK (display_name IS NULL OR char_length(display_name) BETWEEN 1 AND 80) |
| `created_at` | timestamptz | No | server timestamp |
| `updated_at` | timestamptz | No | server timestamp |

本人編集Fieldは `display_name` のみとする。`SPEC-030` §9.2のtrim／空文字→NULL／well-formedでない値（lone surrogate）の拒否／制御文字拒否をAPIで行ってから保存し、DBでも上記CHECKでUnicode code pointsの長さを守る。lone surrogateはUTF-8の `text` に保持できず、DB driverへの送信時にU+FFFDへ置き換わりうるため、DBのCHECKではなくAPIで拒否する。既存rowはNULLで移行でき、Neon Authから氏名・メールを複写しない。氏名・電話・住所・必須onboardingを追加しない。

Neon管理user table（`neon_auth`）へのDB FKは張らない。理由:

- Neon Authは別System of Record / managed schemaである。
- Auth Identity削除・privacy operationがfinancial historyをcascade / RESTRICTで巻き込むことを避ける。
- Hono APIが検証済みAuth Subjectだけをprovisioning入力にする。

Business DB側の1:1は `UNIQUE(auth_subject)` で最終防御する。

**DB-AUTH-001:** Profile provisioningは `INSERT ... ON CONFLICT (auth_subject) DO NOTHING` 後に同じAuth Subjectでselectし、parallel requestを1 Profileへ収束させる。

**DB-AUTH-003:** `DB-AUTH-001` のselectは、`INSERT ... ON CONFLICT` と**別の文**で行う。`READ COMMITTED` はstatementごとにsnapshotを取るため、INSERTとselectを1つの文（CTE等）にすると、並行transactionのcommitを待ってDO NOTHINGになった場合でも、外側のselectが待つ前のsnapshotを使い、正常な並行実行で0件になりうる。別の文のselectが0件の場合は、Business APIがBusiness Profileを削除せず（§12、`DB-FK-004`）`auth_subject` を更新しないことから、out-of-bandな削除・変更か実装の不具合による不整合として扱い、0件を観測したtransactionではProfileを作らず `SPEC-150` `REL-AUTH-009` に従う。DBの一時失敗によるtransaction全体のretryは `SPEC-150` `REL-AUTH-009` に従って再評価する。

Trace: `FR-AUTH-009〜013`, `BR-USR-001〜002`, `AR-ID-001〜006`, `REL-AUTH-005`, `REL-AUTH-009`.

### 14.2 `app.role_assignments`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `profile_id bigint NOT NULL FK -> business_profiles(id) ON DELETE RESTRICT`
- `role text NOT NULL CHECK IN ('STAFF','ADMINISTRATOR')`
- `state text NOT NULL CHECK IN ('ACTIVE','REVOKED')`
- `granted_by_profile_id bigint NULL FK -> business_profiles(id) ON DELETE RESTRICT`
- `revoked_by_profile_id bigint NULL FK -> business_profiles(id) ON DELETE RESTRICT`
- `granted_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `revoked_at timestamptz NULL`
- `created_at timestamptz NOT NULL DEFAULT transaction_timestamp()`

CHECK:

```text
state = ACTIVE  -> revoked_at IS NULL AND revoked_by_profile_id IS NULL
state = REVOKED -> revoked_at IS NOT NULL
```

Partial unique:

```sql
CREATE UNIQUE INDEX ux_role_assignments_profile_role_active
ON app.role_assignments(profile_id, role)
WHERE state = 'ACTIVE';
```

Historyは保持し、revoke時もDELETEしない。

最後のAdministrator喪失防止は単一row CHECKでは表現できない。Role revoke transactionはglobal logical resourceにtransaction-scoped advisory lockを取り、active Administrator countを再評価してからconditional updateする。

```text
pg_advisory_xact_lock(hashtext('app:active-administrator-set'))
```

**DB-AUTH-002:** Neon Auth metadata / Client role claimをRole Assignment tableへ自動同期してauthorityにしない。

Trace: `AR-ROLE-004〜013`, `INV-010-08`.

---

## 15. Sales Configuration tables

### 15.1 `app.entry_ticket_offerings`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `event_id bigint NOT NULL FK -> events(id)`
- `name text NOT NULL`（CHECK `ck_entry_ticket_offerings_name`。`DB-SAL-003`）
- `description text NULL`
- `unit_amount bigint NOT NULL CHECK >= 0`（上限のCHECK `ck_entry_ticket_offerings_unit_amount_limit`。`DB-MNY-003`）
- `currency text NOT NULL`
- `sales_starts_at timestamptz NOT NULL`
- `sales_ends_at timestamptz NOT NULL`
- `sale_control_state text NOT NULL CHECK IN ('ENABLED','SUSPENDED')`
- `sales_capacity integer NOT NULL CHECK >= 0`
- `held_quantity integer NOT NULL DEFAULT 0 CHECK >= 0`
- `committed_quantity integer NOT NULL DEFAULT 0 CHECK >= 0`
- `purchase_limit integer NOT NULL CHECK > 0`
- `checkin_opens_at timestamptz NULL`
- `checkin_closes_at timestamptz NULL`
- `created_at`, `updated_at timestamptz NOT NULL`

CHECK:

```text
sales_starts_at < sales_ends_at
held_quantity + committed_quantity <= sales_capacity
checkin_opens_at < checkin_closes_at, when both non-null
```

`held_quantity` / `committed_quantity` はcapacityのcurrent aggregate counterであり、Allocation historyの代替ではない。変更はAllocation transactionと同時に行う。

### 15.2 `app.karaoke_sales_configurations`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `event_id bigint NOT NULL FK`
- `name text NOT NULL`（CHECK `ck_karaoke_sales_configurations_name`。`DB-SAL-003`）
- `unit_amount bigint NOT NULL CHECK >= 0`（上限のCHECK `ck_karaoke_sales_configurations_unit_amount_limit`。`DB-MNY-003`）
- `currency text NOT NULL`
- `sales_starts_at`, `sales_ends_at timestamptz NOT NULL`
- `sale_control_state text NOT NULL CHECK IN ('ENABLED','SUSPENDED')`
- `purchase_limit integer NOT NULL CHECK > 0`
- `standard_usage_minutes smallint NOT NULL DEFAULT 15 CHECK = 15`
- `standard_maintenance_minutes smallint NOT NULL DEFAULT 5 CHECK = 5`
- `created_at`, `updated_at`

標準batch generationは必ず15分利用 + 5分整備を使用する。例外Slotを許容する場合でもSlot自身の3時刻で表現し、この設定値を改変して標準自体を変更しない。

### 15.3 `app.goods`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `event_id bigint NOT NULL FK`
- `name text NOT NULL`（CHECK `ck_goods_name`。`DB-SAL-003`）
- `description text NULL`
- `unit_amount bigint NOT NULL CHECK >= 0`（上限のCHECK `ck_goods_unit_amount_limit`。`DB-MNY-003`）
- `currency text NOT NULL`
- `sales_starts_at`, `sales_ends_at timestamptz NOT NULL`
- `sale_control_state text NOT NULL CHECK IN ('ENABLED','SUSPENDED')`
- `purchase_limit integer NOT NULL CHECK > 0`
- `created_at`, `updated_at`

No shipping address / carrier / tracking columns are added.

**DB-SAL-003:** `app.entry_ticket_offerings`、`app.karaoke_sales_configurations`、`app.goods` の `name` と、`app.order_items` の `item_name_snapshot`（§17）は、`SPEC-030` `BR-SAL-010` の表示名称の規則に従う。DBは次の名前付きCHECKで、長さ、制御文字、前後の空白（空白だけの値を含む）を守る（`<column>` は各列）。

```text
ck_entry_ticket_offerings_name        (name)
ck_karaoke_sales_configurations_name  (name)
ck_goods_name                         (name)
ck_order_items_item_name_snapshot     (item_name_snapshot)

  char_length(<column>) BETWEEN 1 AND 200
  AND <column> !~ '[\u0001-\u001f\u007f-\u009f]'
  AND <column> !~ '^[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]'
  AND <column> !~ '[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$'
```

`char_length` はUnicode code pointsを数え、`BR-SAL-010` の上限の数え方と一致する。2つ目の正規表現の範囲はUnicode General Category `Cc`（U+0000〜U+001F、U+007F〜U+009F）であり、U+0000は `text` に保存できないため範囲から除く。3つ目と4つ目の正規表現は、値の先頭と末尾がECMAScript `String.prototype.trim()` の除く文字（WhiteSpaceとLineTerminator。U+0009〜U+000D、U+0020、U+00A0、U+1680、U+2000〜U+200A、U+2028、U+2029、U+202F、U+205F、U+3000、U+FEFF）でないこと、すなわち値がtrim後の値と等しいことを表し、1つ目の長さの条件と合わせて、空白だけの値を拒否する。この集合は、`String.prototype.trim()` をNode.js 24（Unicode 16.0）で評価して確かめた25 code pointsであり、Unicode General Category `Zs` の範囲に依存する。実行環境のUnicodeの版が上がって `Zs` が変わった場合は、CHECKと `SPEC-110` 等の入口の検証を同じ仕様変更で揃える。well-formedであることはDBのCHECKで表さない。UTF-8の `text` はsurrogate code pointを保持できない（DB driverへの送信時にU+FFFDへ置き換わりうる。§14.1）ためである。well-formedと、trimしてから保存する入口の正規化は、`SPEC-110` の管理API（`API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004`）、§13.5 の初期データの投入（`DB-SEED-003`）、購入開始でOrder Item Snapshotを作るtransaction（`SPEC-110` §28）で行う。CHECKは最後の防御であり、違反の `23514` を利用者の入力の誤りへ変換しない（`SPEC-110` §50）。既存の行がある環境へは §61 の手順で追加し、検証付きで有効にする（`NOT VALID` のまま残さない）。違反する行が1行でもあればmigrationを失敗させてdeploymentを止め、名称を切り詰め・置換して補正せず、Order Item Snapshotを変更しない（`BR-SAL-002`）。違反する行を持つOrderのための新しいState・Operation・回復手順は追加しない。Productionでは本migrationより前に販売設定・Orderの行を作らない（本改訂の時点でProductionは稼働していない）ことを前提とし、合成データだけを持つ環境（development・staging・test）で違反する行がある場合は、そのDBを作り直して解消する。この前提が成り立たない場合（Productionに本migrationより前の行がある場合）は、別の仕様変更で扱う。Trace: `BR-SAL-010`, `UCR-030-005`。

Trace: `BR-SAL-001〜008`, `BR-SAL-010〜011`, `BR-TKT-001〜004`, `BR-KRK-001〜003`, `BR-GDS-001〜003`.

---

# Part V — Order / Allocation

## 16. `app.orders`

Columns:

| Column | Type | Null | Rule |
|---|---|---:|---|
| `id` | bigint identity | No | PK |
| `public_ref` | uuid | No | UNIQUE |
| `purchase_cause_key` | uuid | No | UNIQUE, purchase-start retry correlation |
| `customer_profile_id` | bigint | No | FK Business Profile |
| `purpose` | text | No | allowed 4 values |
| `state` | text | No | canonical Order State |
| `currency` | text | No | snapshot |
| `total_amount` | bigint | No | `>= 0`、`<= 99999999`（`ck_orders_total_amount_limit`。`DB-MNY-003`） |
| `confirmed_at` | timestamptz | Yes | CONFIRMED時のみ設定 |
| `terminal_at` | timestamptz | Yes | PAYMENT_FAILED / CANCELED / EXPIRED時 |
| `created_at` | timestamptz | No | server timestamp |
| `updated_at` | timestamptz | No | server timestamp |

Purpose CHECK:

```text
ENTRY_TICKET_PURCHASE
KARAOKE_PURCHASE
GOODS_PURCHASE
ENTRY_GOODS_PURCHASE
```

State CHECK:

```text
PREPARED
AWAITING_PAYMENT
CONFIRMED
PAYMENT_FAILED
CANCELED
EXPIRED
REVIEW_REQUIRED
```

Additional unique keys for composite FK:

```text
UNIQUE (id, purpose)
UNIQUE (id, purpose, currency)
UNIQUE (id, customer_profile_id)
```

CHECK:

- `state = 'CONFIRMED'` -> `confirmed_at IS NOT NULL`
- `state <> 'CONFIRMED'` -> `confirmed_at IS NULL`
- `state IN ('PAYMENT_FAILED','CANCELED','EXPIRED')` -> `terminal_at IS NOT NULL`

`REVIEW_REQUIRED` はterminal timestampを要求しない。

**DB-ORD-001:** Customer、Purpose、currency、total amountはOrder作成後の通常operationで変更しない。Hono repositoryはstate / timestamps等、許可columnだけを更新する。

## 17. `app.order_items`

1 Orderは1 Purposeのみである。nullable FK集合を曖昧に放置せず、Purposeとpurchase sourceの組合せをCHECKで完全に制約する。

Columns:

- `id bigint identity PK`
- `order_id bigint NOT NULL`
- `purpose text NOT NULL`
- `line_no integer NOT NULL CHECK > 0`
- `quantity integer NOT NULL CHECK > 0`
- `unit_amount bigint NOT NULL CHECK >= 0`（上限のCHECK `ck_order_items_unit_amount_limit`。`DB-MNY-003`）
- `currency text NOT NULL`
- `line_total_amount bigint GENERATED ALWAYS AS (unit_amount * quantity::bigint) STORED`（上限のCHECK `ck_order_items_line_total_amount_limit`。`DB-MNY-003`）
- `item_name_snapshot text NOT NULL`（CHECK `ck_order_items_item_name_snapshot`。`DB-SAL-003`）
- `entry_offering_id bigint NULL FK -> entry_ticket_offerings`
- `karaoke_slot_id bigint NULL FK -> karaoke_slots`
- `goods_id bigint NULL FK -> goods`
- `created_at timestamptz NOT NULL`

Composite FK:

```text
(order_id, purpose, currency) -> orders(id, purpose, currency)
```

Source CHECK:

```text
ENTRY_TICKET_PURCHASE:
  entry_offering_id IS NOT NULL
  karaoke_slot_id IS NULL
  goods_id IS NULL

KARAOKE_PURCHASE:
  entry_offering_id IS NULL
  karaoke_slot_id IS NOT NULL
  goods_id IS NULL
  quantity = 1

GOODS_PURCHASE:
  entry_offering_id IS NULL
  karaoke_slot_id IS NULL
  goods_id IS NOT NULL

ENTRY_GOODS_PURCHASE:
  karaoke_slot_id IS NULL
  ((entry_offering_id IS NOT NULL AND goods_id IS NULL)
   OR (entry_offering_id IS NULL AND goods_id IS NOT NULL))
```

Unique:

- `UNIQUE(order_id, line_no)`
- `UNIQUE(id, order_id)`
- `UNIQUE(id, purpose)`
- `UNIQUE(id, order_id, purpose)`
- `UNIQUE(id, order_id, purpose, karaoke_slot_id)` for Hold composite FK
- `UNIQUE(id, entry_offering_id)` for Entry Allocation source FK
- `UNIQUE(id, goods_id)` for Goods fulfillment source FK

**DB-ORD-002:** Karaoke OrderはHono purchase-start transactionでOrder Item countを1件に固定する。`quantity=1` とsource CHECKはDBで守る。2件目のKaraoke Order Item挿入はservice transactionで拒否し、confirmation時にも1件であることを再検証する。

**DB-ORD-003:** Order totalとOrder Item合計のcross-row equalityはCheckout作成前・confirmation時のtransaction preconditionとして再計算する。DBは各line totalとcurrency/purpose一致をconstraintで保証する。

**DB-ORD-004:** 各Itemの `purpose` は所属OrderのPurposeと同じであり、複合Orderでも別のitem-purpose列を導入しない。Entry／Goodsの種別は上記の排他的なsource FKで識別する。単独Purposeは全Itemが同じ種別、複合PurposeはEntryとGoodsがそれぞれ1件以上、Karaokeは1明細・数量1であることを購入Transactionで検証する。CHECKは単一rowだけを扱うため、Order全体の構成・金額は購入開始／Checkout開始／確定の各preconditionとして再評価し、構成変更を許可しない。

Trace: `BR-ORD-001〜012`, `PAY-ORD-003〜009`, `DI-030-001〜003`, `DI-030-011〜012`.

## 18. `app.entry_sales_allocations`

Columns:

- `id bigint identity PK`
- `order_item_id bigint NOT NULL UNIQUE`
- `order_id bigint NOT NULL`
- `purpose text NOT NULL CHECK IN ('ENTRY_TICKET_PURCHASE','ENTRY_GOODS_PURCHASE')`
- `offering_id bigint NOT NULL`
- `quantity integer NOT NULL CHECK > 0`
- `state text NOT NULL CHECK IN ('HELD','COMMITTED','RELEASED')`
- `held_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `committed_at timestamptz NULL`
- `released_at timestamptz NULL`

Composite FK:

```text
(order_item_id, order_id, purpose) -> order_items(id, order_id, purpose)
```

また、order itemの `entry_offering_id` と一致することを保証するため、order_itemsに `UNIQUE(id, entry_offering_id)` を置き:

```text
(order_item_id, offering_id) -> order_items(id, entry_offering_id)
```

を設定する。

State/timestamp CHECK:

- HELD: committed/released NULL
- COMMITTED: committed_at NOT NULL, released_at NULL
- RELEASED: released_at NOT NULL, committed_at NULL

Entry purchase start transactionはoffering rowをlockし、`held_quantity + committed_quantity + requested <= sales_capacity` を確認してcounterとAllocationを同時Commitする。

**DB-ENT-001:** `COMMITTED` / `RELEASED` Allocationを `HELD` へ戻さない。conditional updateでState transitionを行う。

## 19. Entry capacity physical invariant

Entry Ticket capacityは次の二層で守る。

1. `entry_ticket_offerings` rowを `FOR UPDATE` してserialized counter update。
2. `CHECK (held_quantity + committed_quantity <= sales_capacity)` をfinal defenseとする。

Acquire:

```text
lock Business Profile
lock Entry Ticket Offering
validate Purchase Limit
insert Order + Order Item
increment offering.held_quantity
insert Allocation HELD
commit
```

Confirmation:

```text
lock Order
lock Allocation
lock Offering
HELD -> COMMITTED が実際に1回成立した場合だけ
  held_quantity -= quantity
  committed_quantity += quantity
Entry Tickets発行
Order CONFIRMED
commit
```

Release:

```text
HELD -> RELEASED が実際に1回成立した場合だけ
held_quantity -= quantity
```

支払前のOrder終端に伴うReleaseは、Offeringをlockした後、counterを下げる前に、`held_quantity` が当該OrderのHELD Allocationの数量の合計以上であることを確かめる。不足すれば何も変えず、`SPEC-150` `REL-REC-018` のConsistency Reviewとする（`UCR-150-006`）。`CHECK (held_quantity >= 0)` は最後の防御のまま残る。

**DB-ENT-002:** counterをAllocation INSERT/UPDATEと別transactionで変更しない。

**DB-ENT-003:** Entry Ticket cancellation / Refundだけではcommitted quantityを自動減算しない。Capacity recoveryは上流Cancellation policyが明示的に許可する専用transactionでのみ行う。

Trace: `BR-TKT-002〜006`, `DI-030-004`, `FR-TKT-025〜026`.

---

# Part VI — Payment Persistence

## 20. `app.checkout_attempts`

Checkout AttemptはDomain Order Stateとは別のPayment-side processing recordである。

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `order_id bigint NOT NULL FK -> orders(id)`
- `attempt_no integer NOT NULL CHECK > 0`
- `stripe_idempotency_key text NOT NULL UNIQUE`
- `creation_result text NOT NULL CHECK IN ('PENDING','SUCCEEDED','FAILED','UNKNOWN')`
- `provider_request_started_at timestamptz NULL`
- `provider_response_at timestamptz NULL`
- `last_error_code text NULL`
- `created_at timestamptz NOT NULL`
- `updated_at timestamptz NOT NULL`

`creation_result` はStripe Session生成呼出しの物理処理結果であり、Order Domain Stateではない。

`provider_request_started_at` は、Stripeを呼ぶためにAttemptを作る、または再利用するtransactionで記録し、最初のprovider callより前にcommitする。既に値がある行では上書きしない。`NULL` の行はProviderを一度も呼んでいない（`SPEC-150` `REL-PAY-013`、`UCR-150-007`）。

Unique: `UNIQUE(order_id, attempt_no)`.

**DB-PAY-001:** Network timeout / response loss時は同じCheckout Attemptと同じ `stripe_idempotency_key` を再利用する。

## 21. `app.payment_bindings`

Columns:

- `id bigint identity PK`
- `order_id bigint NOT NULL FK`
- `checkout_attempt_id bigint NOT NULL UNIQUE FK`
- `stripe_checkout_session_id text NOT NULL UNIQUE`
- `stripe_payment_intent_id text NULL UNIQUE`
- `stripe_charge_id text NULL UNIQUE`
- `checkout_session_created_at timestamptz NOT NULL`
- `payment_deadline_at timestamptz GENERATED ALWAYS AS (((checkout_session_created_at AT TIME ZONE 'UTC') + interval '30 minutes') AT TIME ZONE 'UTC') STORED`
- `payment_completed_at timestamptz NULL`
- `amount_total bigint NOT NULL CHECK >= 0`
- `currency text NOT NULL`
- `is_active boolean NOT NULL DEFAULT true`
- `bound_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `deactivated_at timestamptz NULL`
- `stripe_receipt_url text NULL`

`payment_deadline_at` は `checkout_session_created_at` の30分後である。式は `checkout_session_created_at` をUTCの `timestamp without time zone` へ変換して30分を足し、`AT TIME ZONE 'UTC'` で `timestamptz` へ戻す。PostgreSQLのgenerated columnはIMMUTABLEな式しか受け付けない。`timestamptz + interval` はsessionの `TimeZone` に依存するSTABLEな演算子なので、`checkout_session_created_at + interval '30 minutes'` をそのまま式にすると `generation expression is not immutable` で拒否される（PostgreSQL 17で確認）。`AT TIME ZONE 'UTC'` を挟む式はIMMUTABLEであり、30分は日・月を含まない固定の経過時間であり、UTCには夏時間がないため、すべての入力で `checkout_session_created_at + interval '30 minutes'` と同じ値になる（microsecondまで保つ）。列の型は `timestamptz` のままであり、途中の `timestamp without time zone` の値は保存しない（`DB-TIM-001` に当たらない）。sessionの `IntervalStyle` が既定の `postgres` のとき、`pg_get_expr` はこの式を `(((checkout_session_created_at AT TIME ZONE 'UTC'::text) + '00:30:00'::interval) AT TIME ZONE 'UTC'::text)` と出力する。区間の表記は `IntervalStyle` に依存し、`iso_8601` では `'PT30M'::interval` になる（`UCR-100-006`）。

Partial unique:

```sql
CREATE UNIQUE INDEX ux_payment_bindings_order_active
ON app.payment_bindings(order_id)
WHERE is_active;
```

CHECK:

```text
is_active = true  -> deactivated_at IS NULL
is_active = false -> deactivated_at IS NOT NULL
```

`checkout_attempt_id -> order_id` equalityはtransactionで検証し、必要に応じcomposite FK用 `checkout_attempts UNIQUE(id, order_id)` を設定して:

```text
(checkout_attempt_id, order_id) -> checkout_attempts(id, order_id)
```

とする。

**DB-PAY-002:** Stripe Checkout Session、PaymentIntent、Chargeの各external IDは複数Orderへbindできない。

**DB-PAY-003:** 1 OrderにCustomerが使用可能なActive Checkoutは最大1件。

**DB-PAY-004:** Payment Bindingのamount / currencyはOrder snapshotとbinding transaction内で一致確認する。

**DB-PAY-008:** `stripe_payment_intent_id`・`stripe_charge_id`・`payment_completed_at`・`stripe_receipt_url` は、Bindingの作成（`SPEC-110` §29 transaction B）では `NULL` とし、Business Confirmation transaction（§48 の各Confirmation行）がOrderを `CONFIRMED` にするのと同じtransactionで、確定の根拠のPayment Bindingの行に書く（`SPEC-070` `PAY-CFM-015`、`UCR-070-004`）。値は呼出し側が確定の前にStripeからserver-to-serverで取り直した値とし、`stripe_payment_intent_id` はCheckout SessionのPaymentIntentのID、`stripe_charge_id` はそのPaymentIntentの `latest_charge` のChargeのID（PaymentIntentとそのChargeの `status` がともに `succeeded` の場合だけ。そうでなければ確定へ進まない。`PAY-CFM-015`）、`payment_completed_at` はそのChargeのStripe上の作成時刻（`created`）、`stripe_receipt_url` はそのChargeのReceipt URL（Stripeが返さなければ `NULL`）とする。Payment Bindingの行はOrderのrow lockの下で更新する（Bindingの作成も §48 のCheckout Bindingの行のとおりOrderを先にlockする）。確定の前提（`SPEC-150` `REL-PAY-017`）として、この行の `stripe_payment_intent_id`・`stripe_charge_id` が `NULL` か渡された値と同じであること、別のPayment Bindingが同じ値を持たないことを、UPDATEの前に読取りで確かめる（`DB-PAY-002`）。一意制約（`23505`）はその後の最後の防御であり、発火した場合の扱いは `SPEC-150` `REL-PAY-017` による（consistency failureとして全体をrollbackし、Caseを作らない）。既に `CONFIRMED` のOrder（`PAY-CFM-005` の再試行）では書かない。`stripe_receipt_url` は保存の時に `SPEC-140` `SEC-PAY-017` の照合をせず、書き換えない（照合は表示のたびに行う。`SPEC-180` §30.1）。

Trace: `PAY-CHK-004〜012`, `PAY-WHK-014〜015`, `PAY-IDM-001〜005`, `PAY-CFM-015`.

## 22. `app.webhook_receipts`

Columns:

- `id bigint identity PK`
- `stripe_event_id text NOT NULL UNIQUE`
- `event_type text NOT NULL`
- `stripe_object_id text NULL`
- `stripe_account_id text NULL`
- `livemode boolean NOT NULL`
- `processing_state text NOT NULL CHECK IN ('RECEIVED','PROCESSED','IGNORED','FAILED_RETRYABLE','REVIEW_REQUIRED')`
- `payload_sha256 bytea NOT NULL CHECK octet_length(payload_sha256) = 32`
- `canonical_snapshot jsonb NOT NULL`
- `received_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `processed_at timestamptz NULL`
- `last_error_code text NULL`
- `updated_at timestamptz NOT NULL`

Payload retention decision:

- Webhook署名検証用raw request bodyはrequest処理中にのみ使用する。
- Business DatabaseへStripe Event全文を無差別に保存しない。
- `canonical_snapshot` にはretry / correlationに必要なevent ID/type、object IDs、status、amount、currency、provider timestamps等の最小snapshotを保存する。
- customer billing address、card-related object payload等、Payment reconciliationに不要なfieldは保存しない。
- 原文が必要なRecoveryはStripe APIによるserver-to-server照合を利用する。

**DB-PAY-005:** Receipt `PROCESSED` / `IGNORED` とDomain effectは、可能な範囲で同一DB transactionの最終commitとして成立させる。Domain transaction rollback時にReceiptだけをPROCESSEDへしない。

Indexes:

```text
UNIQUE stripe_event_id
ix_webhook_receipts_retry(received_at) WHERE processing_state IN ('FAILED_RETRYABLE','REVIEW_REQUIRED')
```

Trace: `PAY-WHK-003〜013`, `PAY-IDM-003〜005`, `INV-010-10`.

## 23. `app.refund_records`

Columns:

- `id bigint identity PK`
- `order_id bigint NOT NULL FK -> orders(id)`
- `business_cause_key uuid NOT NULL UNIQUE`
- `stripe_idempotency_key text NOT NULL UNIQUE`
- `stripe_refund_id text NULL UNIQUE`
- `state text NOT NULL CHECK IN ('REQUESTED','PENDING','SUCCEEDED','FAILED','REVIEW_REQUIRED')`
- `requested_amount bigint NOT NULL CHECK > 0`
- `currency text NOT NULL`
- `is_full_refund boolean NOT NULL`
- `requested_by_profile_id bigint NOT NULL FK -> business_profiles(id)`
- `requested_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `provider_updated_at timestamptz NULL`
- `succeeded_at timestamptz NULL`
- `failed_at timestamptz NULL`
- `updated_at timestamptz NOT NULL`

Partial unique for normal full refund:

```sql
CREATE UNIQUE INDEX ux_refund_records_order_live_full
ON app.refund_records(order_id)
WHERE is_full_refund
  AND state IN ('REQUESTED','PENDING','SUCCEEDED','REVIEW_REQUIRED');
```

`FAILED` はProvider上のterminal failureであるため、上流の正規authorizationが新しいRefund Business Causeを作る場合に限り別Recordを許容する。`SUCCEEDED` full refundがあるOrderへ2件目のfull refundはpartial uniqueにより禁止する。

**DB-PAY-006:** Refund amount / currencyはOrder / Payment BindingからServer-sideで導出し、Client amountを保存しない。

**DB-PAY-007:** Refund `SUCCEEDED` とDomain cancellationを同じstateへ統合しない。Domain cancellation failureでもRefund RecordをFAILEDへ巻き戻さない。

Trace: `PAY-RFD-001〜007`, `PAY-IDM-008〜009`.

---

# Part VII — Entry Ticket / QR / Check-in

## 24. `app.entry_tickets`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `order_id bigint NOT NULL`
- `order_item_id bigint NOT NULL`
- `order_purpose text NOT NULL CHECK IN ('ENTRY_TICKET_PURCHASE','ENTRY_GOODS_PURCHASE')`
- `owner_profile_id bigint NOT NULL`
- `issuance_ordinal integer NOT NULL CHECK > 0`
- `state text NOT NULL CHECK IN ('VALID','USED','CANCELED','EXPIRED')`
- `valid_from timestamptz NULL`
- `valid_until timestamptz NULL`
- `issued_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `state_changed_at timestamptz NOT NULL DEFAULT transaction_timestamp()`

Composite FKs:

```text
(order_item_id, order_id, order_purpose) -> order_items(id, order_id, purpose)
(order_id, owner_profile_id) -> orders(id, customer_profile_id)
(order_item_id) -> entry_sales_allocations(order_item_id)
```

Unique:

```text
UNIQUE(order_item_id, issuance_ordinal)
```

CHECK: `valid_from < valid_until` when both set.

**DB-TQR-001:** Entry Ticket発行transactionはOrder Item quantity `N` に対しordinal `1..N` を使用し、既存 `(order_item_id, ordinal)` があればretryでは再利用する。Ordinalがquantity以下であることとN件揃うことはconfirmation transactionで検証する。

Entry AllocationへのFKは複合Order内のGoods明細への誤発行も拒否する。発行前にAllocationが同じItem／Offering／数量で `COMMITTED` になることを同一Transactionで検証する。

TicketにOffering IDを冗長保存せず、Ticket → 同じorder_item_idのEntry Allocation → source Order Itemのentry_offering_idという既存FK経路だけでOfferingを解決する。Allocationの `(order_item_id, offering_id)` FKが同じItemのOffering一致を保証するため、Ticketから別Offeringを指定する入力／保存列を追加しない。

## 25. `app.qr_tokens`

QR TokenはEntry / Karaoke Ticketのどちらか1件だけへ属するcontrolled polymorphic relationとする。

Columns:

- `id bigint identity PK`
- `format_version text NOT NULL CHECK = 'r39x1'`
- `purpose text NOT NULL CHECK IN ('ENTRY','KARAOKE')`
- `entry_ticket_id bigint NULL FK -> entry_tickets(id) ON DELETE RESTRICT`
- `karaoke_ticket_id bigint NULL FK -> karaoke_tickets(id) ON DELETE RESTRICT`
- `lifecycle_state text NOT NULL CHECK IN ('ACTIVE','REVOKED')`
- `lookup_digest bytea NOT NULL UNIQUE CHECK octet_length(lookup_digest) = 32`
- `protected_token_material bytea NOT NULL`
- `protection_key_version integer NOT NULL CHECK > 0`
- `issued_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `revoked_at timestamptz NULL`

CHECK:

```text
purpose='ENTRY'    -> entry_ticket_id IS NOT NULL AND karaoke_ticket_id IS NULL
purpose='KARAOKE'  -> entry_ticket_id IS NULL AND karaoke_ticket_id IS NOT NULL
ACTIVE             -> revoked_at IS NULL
REVOKED            -> revoked_at IS NOT NULL
```

Partial unique:

```sql
CREATE UNIQUE INDEX ux_qr_tokens_entry_active
ON app.qr_tokens(entry_ticket_id)
WHERE lifecycle_state='ACTIVE' AND entry_ticket_id IS NOT NULL;

CREATE UNIQUE INDEX ux_qr_tokens_karaoke_active
ON app.qr_tokens(karaoke_ticket_id)
WHERE lifecycle_state='ACTIVE' AND karaoke_ticket_id IS NOT NULL;
```

`lookup_digest` はServer-only protection secretによるHMAC-SHA-256結果。`protected_token_material` はapplication側で暗号化したopaque envelopeであり、algorithm / nonce等のenvelope detailは `SPEC-140` / `SPEC-180` に委譲する。

**DB-TQR-002:** QR Token平文をBusiness Database columnへ保存しない。

**DB-TQR-003:** TokenがREVOKEDでもhistorical Ticket correlationを保持し、hard deleteしない。

**DB-TQR-004:** TicketがUSED / CANCELED / EXPIREDでもToken rowを削除する必要はない。受付Authorityはcurrent Ticket stateである。

Trace: `TQR-TOK-001〜020`, `TQR-REC-004〜006`.

## 26. `app.entry_checkins`

Columns:

- `id bigint identity PK`
- `entry_ticket_id bigint NOT NULL UNIQUE FK -> entry_tickets(id) ON DELETE RESTRICT`
- `staff_profile_id bigint NOT NULL FK -> business_profiles(id)`
- `staff_role_assignment_id bigint NOT NULL FK -> role_assignments(id)`
- `checked_in_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `created_at timestamptz NOT NULL DEFAULT transaction_timestamp()`

Check-in rowはImmutable Business Event。UPDATE / DELETEをBusiness APIから行わない。

成功transaction:

1. StaffのBusiness Profile（`FOR KEY SHARE`）とactiveなStaff Role Assignment（`FOR SHARE`）、Ticket row `FOR UPDATE` の順にlock。
2. lockの後に、別の文（新しいsnapshot）でToken・Ticket State・Check-in・expiry predicate・Offeringの受付期間（`SPEC-080` `TQR-CHK-017`）を再評価。時刻は `transaction_timestamp()` とし、lock待ちの後の時刻を使わない（同 `TQR-CHK-019`）。lockした文と同じ文で読んだCheck-inは、待つ前のsnapshotの値になりうるため使わない。
3. `UPDATE entry_tickets SET state='USED' ... WHERE id=? AND state='VALID'`。
4. 1 row更新できた場合だけ、Check-inと成功のAudit（`SPEC-160` §36.1）をINSERT。
5. unique `entry_ticket_id` がsecondary defense。
6. Commit。

**DB-TQR-005:** Ticket update、Check-in insert、Audit insertのどれかが失敗すればtransaction全体をrollbackする。

**DB-TQR-006:** retryでTicketがUSEDの場合は既存Check-inをselectし、新しいrowを作らない。

lockの前の読取りで、Tokenが `REVOKED`、Ticketが `USED` でCheck-inがある、またはTicketが `CANCELED`・`EXPIRED` でCheck-inがない場合は、lockせずにその結果を返してよい。どれも正規のOperationでは元に戻らない。`VALID` のTicketと、StateとCheck-inの不整合は、必ずlockの後の値で判定する（`UCR-080-001`）。

Trace: `BR-CHK-001〜006`, `TQR-IDM-001〜011`, `DI-030-007`.

---

# Part VIII — Karaoke

## 27. `app.karaoke_exclusive_scopes`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `event_id bigint NOT NULL FK -> events(id)`
- `name text NOT NULL`
- `sort_order integer NOT NULL DEFAULT 0`
- `created_at`, `updated_at timestamptz NOT NULL`

Exclusive Scopeはhard deleteしない。使用停止のDomain Stateは上流に存在しないため、本書で独自Stateを追加しない。

## 28. `app.karaoke_slots`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `exclusive_scope_id bigint NOT NULL FK -> karaoke_exclusive_scopes(id)`
- `sales_configuration_id bigint NOT NULL FK -> karaoke_sales_configurations(id)`
- `state text NOT NULL CHECK IN ('AVAILABLE','HELD','SOLD','SALES_STOPPED')`
- `usage_start timestamptz NOT NULL`
- `usage_end timestamptz NOT NULL`
- `cycle_end timestamptz NOT NULL`
- `generation_cause_key uuid NOT NULL`
- `generation_candidate_no integer NOT NULL CHECK >= 0`
- `created_at`, `updated_at timestamptz NOT NULL`

CHECK:

```sql
CHECK (usage_start < usage_end);
CHECK (usage_end <= cycle_end);
```

標準15+5を全SlotへDB CHECKで固定しない。理由は `SPEC-030` / `SPEC-090` が例外的な明示3時刻Slotを許容しており、critical invariantは順序とoverlapであるためである。標準batch generation serviceのみ15+5を強制する。

Idempotency unique:

```text
UNIQUE(exclusive_scope_id, usage_start, usage_end, cycle_end)
UNIQUE(generation_cause_key, exclusive_scope_id, generation_candidate_no)
```

### 28.1 Scope overlap exclusion

同一Scopeの全Slot Stateを対象に、Occupancy Interval `[usage_start, cycle_end)` の重複を禁止する。

```sql
ALTER TABLE app.karaoke_slots
ADD CONSTRAINT ex_karaoke_slots_scope_occupancy
EXCLUDE USING gist (
  exclusive_scope_id WITH =,
  tstzrange(usage_start, cycle_end, '[)') WITH &&
);
```

Predicateは付けない。`AVAILABLE`, `HELD`, `SOLD`, `SALES_STOPPED` のすべてがconstraint対象である。

**DB-KRK-001:** Application read-before-writeだけでoverlapを防止しない。

**DB-KRK-002:** `cycle_end == next.usage_start` は `[)` によりoverlapしない。

**DB-KRK-003:** Slot State変更でExclusion対象から外す実装をしない。

Trace: `KRK-SCP-001〜005`, `KRK-TIM-001〜004`, `DI-030-005`, `INV-010-04`.

## 29. Slot generation support

`generation_cause_key` はAdministratorの1 batch requestを表すBusiness Cause。Candidate番号は各Scopeのdeterministic candidate順序を表す。

Batch generation transaction:

1. 対象Scope rowsをInternal ID昇順で `FOR UPDATE`。
2. `window_start < window_end` を確認。
3. 15+5のcandidateをdeterministicに生成。
4. exact-match Slotは既存rowとしてresolve。
5. 非同一overlapはExclusion constraint / pre-checkでconflict。
6. 1件でも非同一conflictがあればtransaction全体rollback。
7. 新規Slotは `AVAILABLE` でinsert。

**DB-KRK-004:** exact-match retryは既存Slot Stateを変更しない。

**DB-KRK-005:** partial batch commitを通常結果にしない。

Trace: `KRK-GEN-001〜009`, `INV-010-10`.

## 30. `app.karaoke_holds`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `order_id bigint NOT NULL`
- `order_item_id bigint NOT NULL UNIQUE`
- `order_purpose text NOT NULL DEFAULT 'KARAOKE_PURCHASE' CHECK = 'KARAOKE_PURCHASE'`
- `customer_profile_id bigint NOT NULL`
- `slot_id bigint NOT NULL`
- `state text NOT NULL CHECK IN ('ACTIVE','COMMITTED','RELEASED','EXPIRED')`
- `hold_acquired_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `hold_expires_at timestamptz GENERATED ALWAYS AS (((hold_acquired_at AT TIME ZONE 'UTC') + interval '45 minutes') AT TIME ZONE 'UTC') STORED`
- `committed_at timestamptz NULL`
- `released_at timestamptz NULL`
- `expired_at timestamptz NULL`
- `created_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `updated_at timestamptz NOT NULL`

`hold_expires_at` は `hold_acquired_at` の45分後である。式は§21の `payment_deadline_at` と同じ理由（generated columnはIMMUTABLEな式だけを受け付け、`timestamptz + interval` はSTABLE）で `AT TIME ZONE 'UTC'` を挟む。45分も固定の経過時間なので、すべての入力で `hold_acquired_at + interval '45 minutes'` と同じ値になる。列の型は `timestamptz` のままである。sessionの `IntervalStyle` が既定の `postgres` のとき、`pg_get_expr` はこの式を `(((hold_acquired_at AT TIME ZONE 'UTC'::text) + '00:45:00'::interval) AT TIME ZONE 'UTC'::text)` と出力する（`iso_8601` では `'PT45M'::interval`。`UCR-100-006`）。

Composite FKs:

```text
(order_item_id, order_id, order_purpose, slot_id)
  -> order_items(id, order_id, purpose, karaoke_slot_id)

(order_id, customer_profile_id)
  -> orders(id, customer_profile_id)
```

Partial unique:

```sql
CREATE UNIQUE INDEX ux_karaoke_holds_slot_active
ON app.karaoke_holds(slot_id)
WHERE state='ACTIVE';
```

`UNIQUE(order_item_id)` は同一Karaoke Order ItemのCheckout retryで新Holdを生成させない。

State timestamp CHECK:

- ACTIVE: committed/released/expired NULL
- COMMITTED: committed_at NOT NULL
- RELEASED: released_at NOT NULL
- EXPIRED: expired_at NOT NULL

**DB-KRK-006:** 45分はDB generated columnで固定し、APIが任意 `hold_expires_at` をinsertしない。

**DB-KRK-007:** 同一SlotのACTIVE Hold最大1件はpartial uniqueで守る。

Trace: `KRK-HLD-001〜012`, `BR-KRK-004〜007`.

## 31. Karaoke Hold acquire transaction

Isolation: `READ COMMITTED` + explicit locks + constraints。

Lock order:

1. `business_profiles` Customer row `FOR UPDATE`
2. `karaoke_slots` target row `FOR UPDATE`
3. referenced sales configuration row `FOR SHARE`

Then:

- Slot `AVAILABLE` / sale predicates / purchase limit再評価
- Order `PREPARED` insert
- Karaoke Order Item insert (`quantity=1`)
- Hold `ACTIVE` insert
- Slot conditional `AVAILABLE -> HELD`
- commit

Purchase Limitは同一Profileのconfirmed Reservation + ACTIVE Holdをqueryする。全purchase-start pathがProfile rowを先にlockするため、同一Customerのparallel purchase limit bypassを防ぐ。

Slot競合はrow lock + conditional update + partial uniqueにより最大1 winnerへ収束する。

**DB-KRK-008:** Loser transactionはHold / Order / Itemを部分Commitしない。

## 32. Checkout activation DB condition

Payment Binding永続化 + Order `AWAITING_PAYMENT` transactionではOrder / Hold / Slotをlockし、generated `payment_deadline_at` に対して:

```text
payment_deadline_at <= hold_expires_at - interval '5 minutes'
payment_deadline_at <= slot.usage_end
expires_at <= slot.usage_end - interval '10 minutes'
expires_at <= hold_expires_at
checkout_session_created_at >= bind_now - interval '5 minutes'
```

を再評価する。`expires_at` は、Stripeへ送ったSessionの `expires_at`（`SPEC-070` §11。Checkout Attemptの `provider_request_started_at` の秒未満を切り捨てた時刻 + 30分 + 60秒）である。列は追加せず、transactionの入力とAttemptの `provider_request_started_at` から求める（`SPEC-090` §12.3、`UCR-070-001`）。`bind_now` は、Order / Hold / Slotのlockをすべて取得した後、Payment Bindingの保存とOrderの状態遷移の直前に一度読んだ `clock_timestamp()` であり、`transaction_timestamp()`・`statement_timestamp()` を使わない（`SPEC-110` §29 手順9。Payment Deadlineが現在時刻より後であることの確認も同じ値で行う）。Sessionの作成が返った後に読む値なので、読んだ後のprocessの停止などで遅れが増えても、`SPEC-090` §12.3 の前提（Sessionの作成から失効までの遅れの増加は5分未満）に含まれる。

これらはcross-table ruleであるためDB CHECKへ隠さず、同一transactionのpreconditionとして実装する。Payment Bindingの30分およびHoldの45分自体はgenerated columnでDB固定する。

**DB-KRK-009:** condition不成立ならOrderをAWAITING_PAYMENTへ更新せず、BindingをactiveとしてCustomerへ返さない。

**DB-KRK-010:** Stripe Session終了結果が不明ならSlot/Holdを解放せず、上流どおりREVIEW_REQUIRED / Consistency Reviewへ送れるrow関係を保持する。

Trace: `KRK-PAY-001〜010`, `PAY-CHK-006〜013`.

## 33. `app.karaoke_reservations`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `order_id bigint NOT NULL`
- `order_item_id bigint NOT NULL`
- `hold_id bigint NOT NULL`
- `customer_profile_id bigint NOT NULL`
- `slot_id bigint NOT NULL`
- `state text NOT NULL CHECK IN ('CONFIRMED','CANCELED')`
- `usage_start_snapshot timestamptz NOT NULL`
- `usage_end_snapshot timestamptz NOT NULL`
- `confirmed_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `canceled_at timestamptz NULL`
- `created_at`, `updated_at timestamptz NOT NULL`

Unique:

```text
UNIQUE(order_item_id)
UNIQUE(slot_id)
UNIQUE(hold_id)
UNIQUE(id, customer_profile_id)
```

Karaoke Holdにcomposite uniqueを設け:

```text
UNIQUE(id, order_id, order_item_id, customer_profile_id, slot_id)
```

Reservationから:

```text
(hold_id, order_id, order_item_id, customer_profile_id, slot_id)
  -> karaoke_holds(id, order_id, order_item_id, customer_profile_id, slot_id)
```

これによりReservation Customer = Hold Customer、Reservation Slot = Hold Slot、Order Item correlationをDB FKで保証する。

CHECK:

```text
usage_start_snapshot < usage_end_snapshot
state='CONFIRMED' -> canceled_at IS NULL
state='CANCELED'  -> canceled_at IS NOT NULL
```

**DB-KRK-011:** 同一Karaoke Order Item / Slot / HoldからReservation最大1件。

**DB-KRK-012:** ReservationにUSED stateを追加しない。

**DB-KRK-013:** cancellation後もrowを保持し、Slot / Holdを削除・再利用しない。

## 34. `app.karaoke_tickets`

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `reservation_id bigint NOT NULL UNIQUE`
- `owner_profile_id bigint NOT NULL`
- `state text NOT NULL CHECK IN ('VALID','USED','CANCELED','EXPIRED')`
- `expires_at timestamptz NOT NULL`
- `issued_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `state_changed_at timestamptz NOT NULL DEFAULT transaction_timestamp()`

Composite FK:

```text
(reservation_id, owner_profile_id)
  -> karaoke_reservations(id, customer_profile_id)
```

`expires_at` はconfirmation時にReservation `usage_end_snapshot` と同値を保存する。cross-table equalityはconfirmation transactionで検証する。

**DB-KRK-014:** Reservation 1 → Karaoke Ticket最大1件は`UNIQUE(reservation_id)`で守る。

**DB-KRK-015:** Ticket Owner = Reservation Customerをcomposite FKで守る。

Trace: `KRK-CFM-001〜005`, `TQR-TKT-005〜010`, `DI-030-003`.

## 35. Karaoke Business Confirmation transaction

Isolation: `READ COMMITTED` + row locks + unique constraints。

Lock order:

1. Order `FOR UPDATE`
2. Karaoke Hold `FOR UPDATE`
3. Karaoke Slot `FOR UPDATE`

Precondition:

- Order purpose/state
- authoritative Payment Binding / amount/currency/deadline
- Hold ACTIVE and Payment completion eligibility
- Slot HELD by same Hold
- no existing conflicting Reservation / Ticket

Atomic effects:

```text
Hold ACTIVE -> COMMITTED
Slot HELD -> SOLD
Reservation insert CONFIRMED
Karaoke Ticket insert VALID
Order AWAITING_PAYMENT|REVIEW_REQUIRED -> CONFIRMED
```

Constraint fallback:

- Hold order item UNIQUE
- Slot ACTIVE Hold partial unique
- Reservation order item UNIQUE
- Reservation slot UNIQUE
- Ticket reservation UNIQUE

**DB-KRK-016:** いずれかがconstraint violation / precondition failureならtransaction全体rollbackし、OrderをCONFIRMEDにしない。

## 36. Reservation cancellation / Check-in race

Cancellation transaction lock order:

1. Karaoke Ticket `FOR UPDATE`
2. Karaoke Reservation `FOR UPDATE`

Check-in transactionも同じTicket rowを最初に `FOR UPDATE` する。

Cancellation winner:

```text
Ticket VALID -> CANCELED
Reservation CONFIRMED -> CANCELED
Slot remains SOLD
Hold remains COMMITTED
```

Check-in winner:

```text
Ticket VALID -> USED
Karaoke Check-in insert
Reservation remains CONFIRMED
```

**DB-KRK-017:** Ticket `VALID` を共通preconditionとし、両方を成功させない。

**DB-KRK-018:** Reservation cancellationでSlot `SOLD -> AVAILABLE` を実行しない。

**DB-KRK-019:** Reservation cancellationでHold `COMMITTED` を変更しない。

Trace: `KRK-CAN-002〜017`, `TQR-IDM-009〜011`, `INV-010-04〜05`.

## 37. `app.karaoke_checkins`

Columns:

- `id bigint identity PK`
- `karaoke_ticket_id bigint NOT NULL UNIQUE FK -> karaoke_tickets(id)`
- `staff_profile_id bigint NOT NULL FK -> business_profiles(id)`
- `staff_role_assignment_id bigint NOT NULL FK -> role_assignments(id)`
- `checked_in_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `created_at timestamptz NOT NULL DEFAULT transaction_timestamp()`

Karaoke time predicateはquery時にReservation snapshot / Ticket expires_atを使用し:

```text
checkin_opens_at = usage_start_snapshot - interval '10 minutes'
checkin_closes_at = usage_end_snapshot
checkin_opens_at <= transaction_timestamp()
transaction_timestamp() < checkin_closes_at
```

を評価する。

DBへ冗長な `checkin_opens_at` / `checkin_closes_at` を保存しない。上流のauthoritative sourceがReservation time snapshotであるためである。

**DB-KRK-020:** `server_now >= usage_end_snapshot` ならDB上TicketがまだVALIDでもCheck-in transactionを成功させない。必要なら同transactionまたは別正規expiration operationでVALID -> EXPIREDを条件付き更新する。

Trace: `KRK-CHK-001〜012`, `TQR-CHK-011〜016`.

---

# Part IX — Goods

## 38. `app.goods_inventory`

1 Goods → 1 Inventory row。

Columns:

- `goods_id bigint PRIMARY KEY FK -> goods(id) ON DELETE RESTRICT`
- `saleable_capacity integer NOT NULL CHECK >= 0`
- `held_quantity integer NOT NULL DEFAULT 0 CHECK >= 0`
- `committed_quantity integer NOT NULL DEFAULT 0 CHECK >= 0`
- `updated_at timestamptz NOT NULL`

CHECK:

```text
held_quantity + committed_quantity <= saleable_capacity
```

**DB-GDS-001:** Inventory rowはGoods作成と同じtransactionで1件作成し、欠落を通常状態にしない。

## 39. `app.goods_order_items`

Goods Order Itemはbase `order_items` の1:1 fulfillment extensionである。

Columns:

- `order_item_id bigint PRIMARY KEY`
- `public_ref uuid NOT NULL UNIQUE`
- `order_id bigint NOT NULL`
- `order_purpose text NOT NULL CHECK IN ('GOODS_PURCHASE','ENTRY_GOODS_PURCHASE')`
- `customer_profile_id bigint NOT NULL`
- `goods_id bigint NOT NULL`
- `state text NOT NULL CHECK IN ('PENDING_PAYMENT','FULFILLABLE','CANCELED')`
- `created_at`, `updated_at timestamptz NOT NULL`

Composite FKs:

```text
(order_item_id, order_id, order_purpose) -> order_items(id, order_id, purpose)
(order_id, customer_profile_id) -> orders(id, customer_profile_id)
(order_item_id, goods_id) -> order_items(id, goods_id)
```

**DB-GDS-002:** Goods Order Item Customer = Order CustomerをDB relationで保証する。

## 40. `app.goods_sales_allocations`

Columns:

- `id bigint identity PK`
- `goods_order_item_id bigint NOT NULL UNIQUE FK -> goods_order_items(order_item_id)`
- `goods_id bigint NOT NULL`
- `quantity integer NOT NULL CHECK > 0`
- `state text NOT NULL CHECK IN ('HELD','COMMITTED','RELEASED')`
- `held_at timestamptz NOT NULL`
- `committed_at timestamptz NULL`
- `released_at timestamptz NULL`

Goods Order Itemに `UNIQUE(order_item_id, goods_id)` を置き、composite FKでGoods一致を保証する。

Inventory acquire / commit / releaseはEntry capacityと同様にInventory rowを`FOR UPDATE`し、counterとAllocation Stateを同一transactionで変更する。

**DB-GDS-003:** `held_quantity + committed_quantity <= saleable_capacity` をCHECKで守り、parallel purchaseで負数 / over-saleを許さない。

**DB-GDS-004:** Allocation commit/releaseのcounter更新は `state='HELD'` のconditional updateが1件更新できた場合だけ実行する。

支払前のOrder終端に伴うreleaseは、Inventoryをlockした後、counterを下げる前に、`held_quantity` が当該OrderのHELD Allocationの数量の合計以上であることを確かめ、不足すれば何も変えず `SPEC-150` `REL-REC-018` のConsistency Reviewとする（§19と同じ。`UCR-150-006`）。同じreleaseで、当該Orderの `PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にする（`SPEC-030` §16.3、`BR-GDS-006`、`UCR-030-003`）。

## 41. `app.goods_handoffs`

1 Goods Order Item → 1 Goods Handoff。

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `goods_order_item_id bigint NOT NULL UNIQUE FK -> goods_order_items(order_item_id)`
- `state text NOT NULL CHECK IN ('PENDING','COMPLETED','VOID')`
- `completed_by_profile_id bigint NULL FK -> business_profiles(id)`
- `completed_role_assignment_id bigint NULL FK -> role_assignments(id)`
- `completed_at timestamptz NULL`
- `voided_at timestamptz NULL`
- `created_at timestamptz NOT NULL`
- `updated_at timestamptz NOT NULL`

CHECK:

- PENDING: completed/voided timestamps NULL
- COMPLETED: completed actor + completed_at required, voided_at NULL
- VOID: voided_at required, completed_at NULL

Goods purchase start transactionでGoods Order ItemとHandoff `PENDING` を同時作成し、1:1欠落を通常状態にしない。

Handoff completion:

1. Goods Order Item / Handoffをlock。
2. Item `FULFILLABLE` + Handoff `PENDING` を確認。
3. `PENDING -> COMPLETED` conditional update。
4. retryでは既存COMPLETED rowを返す。

**DB-GDS-005:** completed HandoffをUPDATE / DELETEしてPENDINGへ戻さない。

Trace: `BR-GDS-001〜013`, `DI-030-006`, `INV-010-10`.

---

# Part X — Cross-functional persistence

## 42. `app.notification_requests`

SPEC-030 Notification Requestの現時点の永続境界だけを定義し、Email provider / template / retry backoffはSPEC-120へ委譲する。

Columns:

- `id bigint identity PK`
- `business_cause_key uuid NOT NULL UNIQUE`
- `notification_type text NOT NULL`
- `recipient_profile_id bigint NOT NULL FK -> business_profiles(id)`
- `source_order_id bigint NULL FK -> orders(id)`
- `source_reservation_id bigint NULL FK -> karaoke_reservations(id)`
- `state text NOT NULL CHECK IN ('PENDING','SENT','FAILED_RETRYABLE','CANCELED')`
- `render_context jsonb NOT NULL DEFAULT '{}'::jsonb`
- `created_at timestamptz NOT NULL`
- `sent_at timestamptz NULL`
- `updated_at timestamptz NOT NULL`

CHECK: source OrderまたはReservationの少なくとも一方が存在する。

`render_context` は通知再生成に必要な非secret snapshotだけを保持し、provider-specific delivery responseを先取りしない。

**DB-XFN-001:** Notification retryは同じ `business_cause_key` rowを更新し、元Order / Reservationを再確定しない。

Trace: `BR-NTF-001〜006`, `DI-030-008`, `INV-010-06`.

## 43. `app.consistency_review_cases`

Domain上の正常Stateを増やさず、人手 / Recoveryへ送る不整合を追跡するsupport table。

Columns:

- `id bigint identity PK`
- `public_ref uuid NOT NULL UNIQUE`
- `dedupe_key text NOT NULL UNIQUE`
- `reason_code text NOT NULL`
- `order_id bigint NULL FK`
- `checkout_attempt_id bigint NULL FK`
- `payment_binding_id bigint NULL FK`
- `refund_record_id bigint NULL FK`
- `karaoke_slot_id bigint NULL FK`
- `karaoke_hold_id bigint NULL FK`
- `karaoke_reservation_id bigint NULL FK`
- `entry_ticket_id bigint NULL FK`
- `karaoke_ticket_id bigint NULL FK`
- `goods_order_item_id bigint NULL FK`
- `auth_subject uuid NULL`（FKなし。`neon_auth` は別System of Recordであり、§14.1と同じ理由でDB FKを張らない）
- `details jsonb NOT NULL DEFAULT '{}'::jsonb`
- `opened_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `resolved_at timestamptz NULL`
- `resolution_note text NULL`

CHECK: 対象FKまたは `auth_subject` の少なくとも1つがnon-null。

CHECK: `auth_subject IS NOT NULL` は `reason_code = 'AUTH_PROFILE_RELATION_INCONSISTENT'` のときだけ許し、そのreasonでは必須とする（すなわち `auth_subject IS NOT NULL` ⇔ 当該reason）。CHECK名はmigrationで明示する（`DB-ARC-007`）。

本書はCaseの業務State enumを追加しない。`resolved_at IS NULL` がphysical unresolved predicateである。

Partial index:

```sql
CREATE INDEX ix_consistency_review_cases_unresolved
ON app.consistency_review_cases(opened_at)
WHERE resolved_at IS NULL;
```

**DB-XFN-002:** `dedupe_key` は同一不整合のretryでCaseを重複作成しないためHono serviceがdeterministicに生成する。

**DB-XFN-003:** Review解消時も原因となったPayment / Ticket / Check-in / Reservation historyを削除しない。

**DB-XFN-004:** `auth_subject` 列は、Business Profile relationが壊れた `AUTH_PROFILE_RELATION_INCONSISTENT` のCaseの対象を示すためだけに使い、§43のCHECK、`SPEC-150` `REL-REC-016` の `dedupe_key` の生成とepochの計算、`REL-REC-010` / `REL-REC-017` の再取得（`app.business_profiles.auth_subject`、§5.1の `auth_read.identity_directory`）にだけ使う。API応答、`details`、log、metric、alert、Audit Event（target refを含む）、dashboard、trace attributeへ出さない（`SEC-PII-002`、`SPEC-160` §49 / `OBS-SEC-007`）。この列のためのindexを追加しない（§45）。

`SPEC-150` `REL-REC-018` のCase（支払前のOrder終端でcounterが不足した場合）は、対象FKに解放しようとしたOrderの `order_id` を使い、`details` は `{"target_refs": [...]}`（不足したEntry Ticket Offering / GoodsのPublic Reference）だけとする（`REL-REC-019`）。本書はOffering / Goodsを指す列を追加しない。

`SPEC-150` `REL-PAY-015` のCase（Checkout Attemptの照合の判定不能）は、対象FKに照合したAttemptの `checkout_attempt_id` と、そのAttemptのOrderの `order_id` の両方を使い、`details` は `{"condition": ..., "provider_status": ...}` だけとする（`REL-REC-020`。値の一覧は同規則）。本書は列・CHECK・indexを追加しない。

`SPEC-150` `REL-PAY-017` のCase（Business Confirmation transactionで前提が成り立たず確定しない場合）は、対象FKに確定しようとしたOrderの `order_id` と、確定の根拠のPayment Bindingの `payment_binding_id` の両方を使い、`details` は `{"condition": ...}` だけとする（`REL-REC-021`。値の一覧は `REL-PAY-017`）。本書は列・CHECK・indexを追加しない。

`SPEC-150` `REL-PAY-018`・`REL-PAY-019` のCase（Webhookで確定へ進まない場合）のうち、`condition` のあるものは `REL-PAY-017` のCaseと同じ対象FK（Orderの `order_id` と、EventのSession IDのPayment Bindingの `payment_binding_id`）と `details`（`{"condition": ...}`）を使う（`REL-REC-021`）。未支払側の終端のOrderへの支払の成功のCaseは、同じ2つの対象FKを使い、`details` は `{}` とする（`REL-REC-022`）。Payment Bindingへ解決できないSession（`REL-WHK-010`）は、対象FKがないためCaseを作らない（上のCHECK）。本書は列・CHECK・indexを追加しない。

Entry Ticketの `SPEC-150` `REL-TQR-007` のCase（Active QR Tokenを復元できない場合）は、対象FKにそのTicketの `entry_ticket_id` だけを使い、`details` は `{"condition": ...}` だけとする（`REL-REC-023`。値の一覧は同規則）。本書は列・CHECK・indexを追加しない。

Entry TicketのStateとCheck-inの不整合（`SPEC-150` `REL-TQR-010`）のCaseも、対象FKにそのTicketの `entry_ticket_id` だけを使い、`details` は `{"condition": ...}` だけとする（`REL-REC-024`。値の一覧は同規則）。本書は列・CHECK・indexを追加しない。

Trace: `BR-ORD-010`, `PAY-REC-*`, `TQR-REC-*`, `KRK-REC-*`, `REL-AUTH-005`, `REL-AUTH-009`, `REL-PAY-015`, `REL-PAY-017`, `REL-PAY-018`, `REL-PAY-019`, `REL-WHK-010`, `REL-TQR-007`, `REL-TQR-010`, `REL-REC-016〜024`.

## 43.1 `app.idempotency_records`

`SPEC-110 §18.1` のTransport Idempotency replay記録（`UCR-110-003`）を保存するsupport table。Domain上の重複防止のauthorityではなく、補助記録である（`SPEC-110` `API-IDM-001`）。Domain State・Business Causeを追加しない。

Columns:

- `id bigint identity PK`
- `principal_profile_id bigint NOT NULL FK -> business_profiles(id)`（`ON DELETE RESTRICT`）
- `operation_id text NOT NULL`（`SPEC-110` のAPI Operation ID）
- `key_digest bytea NOT NULL CHECK octet_length(key_digest) = 32`（受信した `Idempotency-Key` 値のSHA-256）
- `request_digest bytea NOT NULL CHECK octet_length(request_digest) = 32`（normalized requestのcanonical表現のSHA-256）
- `result_ref_type text NULL`（結果の種類。参照の種類とlookupの列を決める）
- `result_refs uuid[] NOT NULL DEFAULT '{}'`（結果を再特定するための参照の集合。`result_ref_type` ごとに参照の種類とlookupの列を定める。Public Referenceを持つresourceは `public_ref`、Public Referenceを持たないRefund Recordは `refund_records.business_cause_key` とする。結果が複数のresourceに及び、Domain側の関係から元の結果集合を一意に再特定できないOperationでは、元の結果の全resourceの参照を保持する。例: 既存のexact-match Slotを再利用する `API-ADM-KRK-003` は、新規と再利用の全Slotの `public_ref` を保持する。要素数の上限は当該Operationの入力上限に従う）
- `created_at timestamptz NOT NULL DEFAULT transaction_timestamp()`
- `expires_at timestamptz NOT NULL DEFAULT transaction_timestamp() + interval '24 hours'`

Constraints / index:

```text
ux_idempotency_records_principal_operation_key UNIQUE(principal_profile_id, operation_id, key_digest)
ck_idempotency_records_expiry CHECK (expires_at = created_at + interval '24 hours')
ck_idempotency_records_result_ref CHECK ((result_ref_type IS NULL) = (cardinality(result_refs) = 0))
```

lookupはこのUNIQUE indexが担い、追加のindexを作らない。`expires_at` はgenerated columnにせず、既定値とCHECKで決める。`created_at` は `transaction_timestamp()`、`expires_at` はその24時間後とし、`ck_idempotency_records_expiry` が両者の関係を固定する（両者の関係を満たさないINSERT / UPDATEはCHECKで拒否される）。時刻を決めるのはDBの `transaction_timestamp()` であり、Clientは時刻を指定できない。ここでのClientは、HTTPのClientと、Business API（Hono repository）の中で記録を書くコードの呼出し側を指す。記録を書くコードは時刻を入力に取らず、INSERTでも期限切れの行の再利用（`DB-IDM-003`）でも、`created_at` を `transaction_timestamp()`、`expires_at` をその24時間後とする（`DB-TIM-002`）。時刻の列の保護は `app_api_runtime` のDB権限に求めない（保証しない）。`DB-IDM-003` の再利用は `created_at` と `expires_at` のUPDATEを要するため、runtimeの権限で2列を一緒に動かすことはDBでは防げない。INSERTの権限は、時刻の列を除いた列単位にしてよい（必須ではない）。時刻をDB triggerで決めることはしない（§58、`DB-TIM-003` の方針。時刻は既定値とHono repositoryの文で決める）。期限が本来の値からずれると、ずれた範囲で `SPEC-110` `API-IDM-006` の判定が変わる。早まった場合は、本来の24時間以内の同じkeyの要求が初回として処理され、replay（同じ内容）と `409 IDEMPOTENCY_KEY_REUSED`（別の内容）の保証が失われる。遅れた場合は、24時間を過ぎた同じkeyの要求がreplayまたは `409` になる。早まった場合、Domain側に同一Business Causeの一意性があるOperationでは、Domain Business Cause / DB uniqueが二重の業務効果を防ぐ（`SPEC-110` `API-IDM-001`、`API-IDM-010`、`SPEC-170` `TST-IDM-008`）。その一意性がないOperation（`SPEC-110` §52で「transport key + normalized request」を主とするもの）では、早まった範囲の同じkeyの再送が別の要求として処理されうる。早まる場合の影響は記録の喪失・未作成（`API-IDM-010`）と同じ種類であり、遅れる場合の影響は二重の業務効果を生まない。

`result_ref_type` / `result_refs` は、INSERTの時点では結果の行がまだないため未設定（NULLと空配列）でよく、同じtransactionの中で結果の行を作った後に `UPDATE` で設定してよい。

**DB-IDM-001:** raw `Idempotency-Key`、応答body、Checkout URL、Stripe Session ID、Email等の個人情報、QR tokenをこの表に保存しない。保存するのはPrincipal（Business Profile）、Operation ID、digest、結果の参照、時刻だけである（`SPEC-110` `API-IDM-005`、`API-IDM-007`）。

**DB-IDM-002:** 行のINSERTは、そのOperationで業務更新を最初にcommitするtransaction（`SPEC-110` `API-IDM-004`）の中で、§47のlock順序に従う位置に置く。ただし、最初の業務commitの前にProvider操作を行う `SPEC-110` `API-ORD-002`（`AWAITING_PAYMENT` のOrderの取消）では、Provider操作の前の、記録だけを書く最小のtransactionに置く（業務rowをlockせず、Provider操作の前にcommitする。`SPEC-110` §30 手順2、`UCR-110-020`）。Business Profileを `FOR UPDATE` するOperationでは、そのlockの**後**にINSERTする（先にINSERTすると、FKの検査が親のProfile rowへ `FOR KEY SHARE` を取り、同じProfileについて2つのtransactionがそれぞれKEY SHAREを取った後に `FOR UPDATE` へ引き上げようとして互いに待つdeadlockになりうるため）。Profileをlockしないadmin等のOperationでは、他の業務rowのlockより前にINSERTする。同じ一意キーのINSERTが競合した場合は、先のtransactionの終了後に既存行を読み直し、`SPEC-110` `API-IDM-006` で判定する（`23505` はknown idempotent duplicateとして分類する。§46）。最初の業務commitの後のtransaction（外部呼出しの後のtransaction Bなど）では重ねて書かない（`DB-TXN-003`）。

**DB-IDM-003:** 保持期間は `created_at` から24時間（`expires_at`）とする。期限切れの行は存在しないものとして扱い、同じ一意キーの再利用は、条件付き（`expires_at` 以後）の `UPDATE` で `request_digest`、`result_ref_type`、`result_refs`、`created_at`、`expires_at` を更新する（`created_at` は `transaction_timestamp()`、`expires_at` はそれに24時間を足した値）。Business APIは行をDELETEせず、purgeの関数・job・roleも定義しない（`app_api_runtime` に `DELETE` を与えない。`SPEC-180 §22.2`）。この表は§12の業務履歴ではなく、業務DBのsupport tableである。保存するのはPrincipal（Business Profile）、Operation ID、digest、結果の参照、時刻だけで、個人情報・応答body・Checkout URLを含まないため、`SPEC-140` `SEC-PII-013` の「二次copyを増やさない」対象のtemporary artifact / support exportには当たらない。同じ理由でBusiness APIは `DELETE` を発行しない。

Trace: `API-IDM-001〜010`, `TST-IDM-003〜008`, `INV-010-10`.

## 44. Audit persistence boundary

SPEC-160のAudit Event taxonomyを本書で先取りしないため、generic audit tableは**SPEC-100では作成しない**。

この決定は「後で決める」ではなく、責務分離として次をCanonicalとする。

- 各Business Event tableはactor / source / timestamp / immutable relationを保持する。
- Role Assignment、Check-in、Refund、Payment、Handoff等のsource identifiersはSPEC-160が後続append-only audit tableから参照できる。
- SPEC-160は後方互換migrationで専用audit tableを追加する。
- 現行Business tableへprovider log / HTTP log等を混在させない。

---

# Part XI — Index Design

## 45. Required indexes

PK / UNIQUE constraintにより自動生成されるindexは重複して追加しない。

### 45.1 Identity / Owner

| Query | Index |
|---|---|
| Auth Subject → Profile | `UNIQUE business_profiles(auth_subject)` |
| Active role lookup | `ux_role_assignments_profile_role_active` |
| Customer → Order | `ix_orders_customer_created(customer_profile_id, created_at DESC)` |
| Customer → Entry Ticket | `ix_entry_tickets_owner_issued(owner_profile_id, issued_at DESC)` |
| Customer → Karaoke Reservation | `ix_karaoke_reservations_customer_time(customer_profile_id, usage_start_snapshot DESC)` |
| Customer → Goods Order Item | `ix_goods_order_items_customer_created(customer_profile_id, created_at DESC)` |

### 45.2 Order / Payment

| Query | Index |
|---|---|
| Order → Order Item | `UNIQUE(order_id, line_no)` |
| Order → Checkout Attempts | `ix_checkout_attempts_order_attempt(order_id, attempt_no DESC)` |
| Order → Payment Binding history | `ix_payment_bindings_order_bound(order_id, bound_at DESC)` |
| Active Checkout | `ux_payment_bindings_order_active` |
| Stripe Session | `UNIQUE(stripe_checkout_session_id)` |
| Stripe PaymentIntent | `UNIQUE(stripe_payment_intent_id)` |
| Stripe Event | `UNIQUE(stripe_event_id)` |
| Stripe Refund | `UNIQUE(stripe_refund_id)` |
| Webhook retry | partial `ix_webhook_receipts_retry` |

### 45.3 Entry

- `ix_entry_allocations_offering_state(offering_id, state)`
- `ix_entry_tickets_order_item(order_item_id)` is不要 because `UNIQUE(order_item_id, issuance_ordinal)` supports the prefix lookup.
- Ticket Public Reference unique index.
- Check-in Ticket unique index.

### 45.4 Karaoke

| Query | Index |
|---|---|
| Date / schedule | `ix_karaoke_slots_usage_start(usage_start)` |
| Scope chronological | `ix_karaoke_slots_scope_usage(exclusive_scope_id, usage_start)` |
| Scope overlap | GiST exclusion backing index |
| Active Hold by Slot | `ux_karaoke_holds_slot_active` |
| Active Holds by Customer / purchase limit | `ix_karaoke_holds_customer_active(customer_profile_id, slot_id) WHERE state='ACTIVE'` |
| Reservation by Slot | `UNIQUE(slot_id)` |
| Reservation → Ticket | `UNIQUE(karaoke_tickets.reservation_id)` |
| Admin Reservation search | `ix_karaoke_reservations_state_time(state, usage_start_snapshot DESC)` |

`PG-KRK-002` の日付 + 1時間bucketは `usage_start` のUTC range scanを使用し、Tokyo local hourへのbucket分類はSQL expressionまたはservice layerで行う。専用hour columnは保存しない。

### 45.5 QR / Check-in

- `UNIQUE(qr_tokens.lookup_digest)`
- partial active-token indexes 2件
- `UNIQUE(entry_checkins.entry_ticket_id)`
- `UNIQUE(karaoke_checkins.karaoke_ticket_id)`

### 45.6 Goods / Cross-functional

- `ix_goods_allocations_goods_state(goods_id, state)`
- `ix_goods_handoffs_pending(created_at) WHERE state='PENDING'`
- `ix_notification_requests_pending(created_at) WHERE state IN ('PENDING','FAILED_RETRYABLE')`
- `ix_consistency_review_cases_unresolved`
- `ux_idempotency_records_principal_operation_key`（UNIQUEで足りるため、追加のindexは作らない。§43.1）

### 45.7 Admin Order search

- `ix_orders_admin_state_created(state, created_at DESC)`
- `ix_orders_admin_purpose_created(purpose, created_at DESC)`

Email / free-text search用のGIN / trigram indexはSPEC-130で実際のsearch contractが決まるまで追加しない。不要なwrite amplificationを避ける。

**DB-IDX-001:** Public ReferenceのUNIQUE indexと同一columnのnormal indexを重複作成しない。

---

# Part XII — Transaction / Concurrency Design

## 46. Default isolation / lock policy

通常Business TransactionはPostgreSQL `READ COMMITTED` を使用し、競合するlogical resourceをexplicit row lockする。

採用理由:

- critical resourceが明確なため、全transactionをSERIALIZABLEにする必要がない。
- row lock + conditional update + UNIQUE / CHECK / EXCLUDEでwinnerを明確にできる。
- unnecessary serialization failureを減らせる。

`SERIALIZABLE` は下流実装が複数predicateを安全にrow lockできない新しいtransactionを追加するときのみ使用し、本書の標準pathでは必須としない。

Retryable PostgreSQL error:

- `40001` serialization failure
- `40P01` deadlock detected
- `55P03` lock timeout（`lock_timeout`超過。回数・backoffは `SPEC-150` §11）

Constraint result:

- `23505` unique violation
- `23514` check violation
- `23503` foreign key violation
- `23P01` exclusion violation

Constraint violationは原則Business conflict / implementation defectとして分類し、blind retryしない。既知のidempotent duplicate / concurrency loserである場合だけcurrent rowを再読込して既存結果へ収束する。

**DB-TXN-001:** retry回数 / backoffはSPEC-150が定義する。

## 47. Lock ordering

Deadlockを減らすため、同一種類rowを複数lockする場合Internal ID昇順とし、cross-entity operationは以下の順を原則とする。

```text
Business Profile
  -> Sales resource / Inventory / Slot
  -> Order
  -> Order Item / Allocation / Hold
  -> Reservation / Ticket
  -> Check-in / Handoff
```

業務Operationの認可のためにStaffのRole Assignmentを `FOR SHARE` でlockする場合は、Business Profileの後、他のresourceの前とする。

Payment confirmationのように既存Orderがrootのoperationは:

```text
Order -> Allocation/Hold -> Capacity/Inventory/Slot -> Entitlement
```

とする。各operationの具体順は次表を優先する。

Entry／Goodsの全購入開始経路（単品互換APIを含む）は、Profile → 全Offering（ID昇順）→ 全Goods Inventory（goods_id昇順）を共通順とする。既存Orderの複合確定／解放はOrder → 全Entry Allocation（ID昇順）→ 全Goods Allocation（ID昇順）→ 全Offering（ID昇順）→ 全Inventory（goods_id昇順）→ 全権利の順でlockする。支払前の解放（Goods単独を含む）では、権利の位置で当該OrderのGoods Order Item（`order_item_id` 昇順）を更新する（`SPEC-030` §16.3）。同じTransaction内でこの資源順を逆転させない。Stripe／ZeptoMail呼出しはlock保持中に行わない。`Idempotency-Key` を受けるOperationは、`app.idempotency_records` の行のINSERT位置も同じ順序に従う（§43.1 `DB-IDM-002`。Business Profileを `FOR UPDATE` するOperationではその後、しないOperationでは他の業務rowのlockより前）。

## 48. Business Transaction matrix

| Transaction | Locks / primitive | Isolation | Constraint fallback / retry behavior |
|---|---|---|---|
| Business Profile provisioning | `UNIQUE(auth_subject)`, `INSERT ON CONFLICT` | READ COMMITTED | parallel insertは同Profileを再select。再selectは別の文（`DB-AUTH-003`）。0件を観測したtransactionではProfileを作らず同じtransactionでCaseを起票（`REL-AUTH-009`） |
| Role Assignment update | target assignment `FOR UPDATE`; Administrator set変更時advisory lock | READ COMMITTED | active partial unique; deadlock retryable |
| Entry allocation + Order create | Profile `FOR UPDATE` → Offering `FOR UPDATE` | READ COMMITTED | capacity CHECK; allocation unique; rollbackでcounter/order残さない |
| Karaoke Hold + Slot HELD + Order PREPARED | Profile `FOR UPDATE` → Slot `FOR UPDATE` | READ COMMITTED | partial active Hold unique; slot conditional update; Exclusion constraint |
| Goods allocation + Order create | Profile `FOR UPDATE` → Inventory `FOR UPDATE` | READ COMMITTED | inventory CHECK; allocation unique |
| Cart allocation + Order create（Entry-only／Goods-only／複合） | Profile → 全Offering昇順 → 全Inventory昇順 | READ COMMITTED | 全Item成立時だけOrder／明細／全HELD Allocation／Goods履行拡張を一括Commit。1件でも不成立ならcounterを含め全Rollback |
| Checkout Attempt create / recovery（`SPEC-110` §29 手順4） | Order `FOR UPDATE` → 最新のAttempt `FOR UPDATE` | READ COMMITTED | 同じOrderの並行要求はOrderのrow lockで直列化し、`UNIQUE(order_id, attempt_no)` は最後の防御とする。起点から60秒以内の `PENDING` を見た要求はProviderを呼ばず何も変えない（`SPEC-150` `REL-PAY-013`） |
| Checkout Binding + Order AWAITING_PAYMENT | Order `FOR UPDATE` → Attempt `FOR UPDATE`; KaraokeはHold/Slotもlock | READ COMMITTED | active binding partial unique; 30m generated deadline; exact Karaoke time predicate |
| Entry Business Confirmation | Order → Allocation → Offering locks | READ COMMITTED | ticket `(item, ordinal)` unique; allocation conditional commit。lockの後に確かめる前提（`SPEC-150` `REL-PAY-017`）が成り立たなければ確定せず、Orderの `REVIEW_REQUIRED` への変更（既に `REVIEW_REQUIRED` なら変えない）とCase、Webhookから呼ばれた場合はReceiptの `REVIEW_REQUIRED` を同じtransactionでcommitし、Allocation・counter・Ticket・Notification Request・Payment Bindingを変えない。Receiptの条件付き更新が0行の場合と、commitされていないと分かるDBの失敗（`COMMIT` より前の文のerror。前提の確認の後のPayment Bindingの `23505` を含む）は全体をrollbackする。`COMMIT` の結果が不明な場合（`COMMIT` への `57014`、`COMMIT` 送信後の接続断）は、確定とReviewのどちらのtransactionでも未commitと断定せず、`SPEC-150` `REL-DB-006`・`REL-DB-010` の `UNKNOWN_RESULT` に従う |
| Webhook Review recording（`SPEC-150` `REL-PAY-018`） | Order `FOR UPDATE`（Payment Bindingは同じlockの下で読み直す。Allocation / Hold・counterはlockしない） | READ COMMITTED | Order（`AWAITING_PAYMENT`・`PREPARED` のときだけ `REVIEW_REQUIRED`）、Case（`ON CONFLICT (dedupe_key) DO NOTHING` に当たる文）、Receiptの条件付き更新を同じtransactionでcommitし、Allocation・counter・権利・Notification Request・Payment Bindingを変えない。Receiptの条件付き更新が0行なら全体をrollbackする |
| Karaoke Business Confirmation | Order → Hold → Slot locks | READ COMMITTED | Reservation item/slot unique; Ticket reservation unique |
| Goods Business Confirmation | Order → Allocation → Inventory → Goods Order Item | READ COMMITTED | inventory CHECK; allocation conditional commit |
| Combined Business Confirmation | §47の既存Order共通順 | READ COMMITTED | 全Entry Allocation COMMITTED＋全Ticket発行＋全Goods Allocation COMMITTED＋全Goods Item FULFILLABLE＋Order CONFIRMEDを一括Commit。不成立なら部分権利をCommitせず既存Recovery契約へ |
| Combined payment failure / cancel / expiry | §47の既存Order共通順 | READ COMMITTED | 当該Orderの全HELD Allocation解放・counter更新・Goods未払Item取消を一括Commit。COMMITTED Allocationを解放しない。counterが不足すれば何も変えず `SPEC-150` `REL-REC-018` |
| Payment failure / cancel / expiry resource release | Order → Allocation/Inventory or Hold/Slot（Goodsは§47の既存Order共通順で、Goods Order Itemを最後） | READ COMMITTED | release only from HELD/ACTIVE; counter update only winner。Goods Orderは当該Orderの `PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にする（`SPEC-030` §16.3、`UCR-030-003`）。Entry / Goodsのcounterが不足すれば何も変えず `SPEC-150` `REL-REC-018` |
| Reservation cancellation | Karaoke Ticket → Reservation | READ COMMITTED | common Ticket VALID precondition; Slot remains SOLD |
| Entry QR initial provisioning（`SPEC-110` `API-TKT-003`） | 明示のrow lockなし。Ticket `VALID`・Check-inなしを条件にしたconditional INSERT（FK検査がTicket rowへ `FOR KEY SHARE` を取り、Check-inの `FOR UPDATE` と直列化する）→ 別の1つの文でOwner・OrderのState・Ticket State・Check-in・Active Tokenを読み直し、対象でない、または `VALID` かつCheck-inなしでなければrollback | READ COMMITTED | `ux_qr_tokens_entry_active` をconflict targetに明示する。loserも同じ文の値で同じ判定を行い、`API-TKT-003` の4の検査（復元、key version）を通ったTokenだけを返す。`lookup_digest` の一意制約の競合は隠さず欠陥として扱う |
| Entry QR復元不能のCaseの記録（`SPEC-150` `REL-REC-023`） | 明示のrow lockなし。Ticket State・Check-in・Active Tokenの読み直し → CaseのINSERT（FK検査がTicket rowへ `FOR KEY SHARE` を取り、QR Token rotationとCheck-inの `FOR UPDATE` と直列化する）→ 別の文で読み直し、起票の条件が成り立たなければINSERTを取り消す | READ COMMITTED | `ON CONFLICT (dedupe_key) DO NOTHING` に当たる文。既存Caseへ収束した場合はTicket rowをlockしない |
| QR Token rotation（`SPEC-110` `API-ADM-TQR-001`） | Ticket `FOR UPDATE` → Active Tokenの失効 → 新しいTokenのINSERT | READ COMMITTED | active partial unique（`SPEC-150` `REL-TQR-003`） |
| Entry Check-in | StaffのBusiness Profile `FOR KEY SHARE` → Role Assignment `FOR SHARE` → Entry Ticket `FOR UPDATE` → 別の文で再評価（§26） | READ COMMITTED | Ticket unique Check-in; conditional VALID->USED。成功のAuditを同じtransactionでINSERT |
| Entry TicketのStateとCheck-inの不整合のCaseの記録（`SPEC-150` `REL-REC-024`） | Entry Ticket `FOR UPDATE` → 別の文でState・Check-in・件数を読み直し → CaseのINSERT。Check-inの経路ではEntry Check-inと同じtransactionで行う | READ COMMITTED | `ON CONFLICT (dedupe_key) DO NOTHING` に当たる文。TicketとCheck-inを変えない |
| Karaoke Check-in | Karaoke Ticket `FOR UPDATE` → Reservation row | READ COMMITTED | unique Check-in; time predicate; cancellation race serialized by Ticket lock |
| Goods Handoff | Goods Order Item → Handoff `FOR UPDATE` | READ COMMITTED | one Handoff unique; PENDING conditional update |
| Slot sales stop / edit | Slot `FOR UPDATE` | READ COMMITTED | current state rule + exclusion on time/scope edit |
| Slot batch generation | Scope rows ascending `FOR UPDATE` | READ COMMITTED | exact unique + exclusion; all-or-nothing |
| Initial data seeding（§13.5） | `pg_advisory_xact_lock(hashtext('app:initial-data-seed'))` → 対象ごとの件数の判定 | READ COMMITTED | 対象ごとに0件のときだけ作成（保留の対象は作らない）。全体rollback。既存行を更新しない（`DB-SEED-001〜002`） |

`Idempotency-Key` を受けるOperationのうち、**そのOperationで業務更新を最初にcommitするtransactionだけ**が、`app.idempotency_records` の行のINSERTを含む（位置は §43.1 `DB-IDM-002`。`SPEC-110` `API-ORD-002` でProvider操作の前に記録を確定した場合は、上表の解放のtransactionではINSERTしない）。上表のCheckout Binding等、最初の業務commitの後のtransaction（外部呼出しの後のtransaction Bなど）では記録を重ねてINSERTしない。業務更新を伴わず成功する場合は `SPEC-110` `API-IDM-004` に従う。記録のINSERT失敗はそのtransaction全体のrollbackとする。

## 49. Database temporary failure / partial commit

**DB-TXN-002:** Pure Business Database mutationは上表の単一transaction境界でall-or-nothingとする。

**DB-TXN-003:** Stripe network callをDB transactionへ含めない。外部side effectが先に発生してDB binding保存に失敗した場合、Checkout Attemptを `UNKNOWN` / Order `PREPARED` または上流に従う `REVIEW_REQUIRED` で追跡し、同じStripe idempotency keyで結果回復する。

**DB-TXN-004:** DB commit成功後のHTTP response lossはtransactionをrollbackしない。retryはBusiness Cause / unique relationから既存結果を返す。

**DB-TXN-005:** Cart作成は `DB-ORD-004` の構成、全Itemの価格Snapshot／数量、Account Limit（有効確保＋確定済み）を同じlock境界で評価する。同一対象の重複ItemはAPIで拒否する。各Allocation.quantityはsource Item.quantityと一致し、Entry／Goodsいずれのcounterも1回だけ更新する。不成立Item情報はrollback後の安全な結果として返す。複合確定で一部資源が失われたときはOrder全体のReviewとし、片側の権利だけを有効化しない。通知要求の補完は `SPEC-120` の同一Business Causeで行い、業務確定を再実行しない。

---

# Part XIII — Query / Authorization Support

## 50. Owner-safe query primitives

下流SPEC-110は少なくとも次を直接実装可能である。

### 50.1 Current Profile

```text
business_profiles.auth_subject = verified_neon_subject
```

unique constraintにより0..1件。0件はprovisioning、複数はDB上不可能。

### 50.2 Owner Order detail

```text
orders.public_ref = :order_ref
AND orders.customer_profile_id = :verified_profile_id
```

### 50.3 Owner Entry Ticket

```text
entry_tickets.public_ref = :ticket_ref
AND entry_tickets.owner_profile_id = :verified_profile_id
```

### 50.4 Owner Karaoke Reservation

```text
karaoke_reservations.public_ref = :reservation_ref
AND karaoke_reservations.customer_profile_id = :verified_profile_id
```

### 50.5 Owner Goods Order Item

```text
goods_order_items.public_ref = :goods_item_ref
AND goods_order_items.customer_profile_id = :verified_profile_id
```

**DB-SEC-001:** Public Reference lookup後にClient側でOwner filterする設計を禁止する。

## 51. QR lookup primitive

1. Payload format / purposeをSPEC-080どおりvalidation。
2. token componentからServer-only secretでHMAC-SHA-256 digest生成。
3. `qr_tokens.lookup_digest` unique lookup。
4. stored purpose / target FK / Ticket typeをcross-check。
5. Ticket rowをcheck-in transactionでlock。

Digest lookupはB-tree unique indexを使用し、Token plaintext searchをしない。

## 52. Admin / recovery query support

- Order: state / purpose / created_at indexes
- Payment: Order → Binding / Attempt、Stripe external unique IDs
- Reservation: state / usage time / Customer
- Handoff: pending partial index
- Review: unresolved partial index

Admin / Staffが何を表示できるかはSPEC-130、Recovery手順はSPEC-150が定義する。DB indexの存在はAuthorizationを付与しない。

---

# Part XIV — Security Boundary

## 53. Database access / RLS decision

本システムではBusiness Schema `app` に対する一般利用者RLS authorizationを**採用しない**。

理由:

- `SPEC-010` の業務アクセス主体はHono APIである。
- Browser / React SPAはBusiness Databaseへ直接接続しない。
- `SPEC-060` のAuthorization Principal / Role Assignment / Owner ruleをHono APIへ集約する。

代わりに:

```text
REVOKE ALL ON SCHEMA app FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app FROM PUBLIC;
```

相当の権限制御を行い、専用server DB roleだけへ必要privilegeを与える。Data API / Browser向けroleは実在するroleを列挙して同様に閉じ、`anon` / `authenticated`という特定Providerのrole名が存在するとは仮定しない。Neon Data APIを本システムの業務・認証Directory参照に使用しない。

RLSを「念のため」有効化してauthorization logicを二重実装しない。将来Browser direct DB accessを導入する場合はSystem Boundary変更であり、SPEC-010 / SPEC-060の変更が先に必要である。

**DB-SEC-002:** Hono API DB roleが高権限であっても、Client role claimをそのままDB roleへ写像しない。

## 54. Sensitive data

- Password / refresh credential: 保存禁止
- Stripe card data: 保存禁止
- Stripe secret / webhook secret: Business tableへ保存禁止
- QR token plaintext: 保存禁止
- QR protected material: `bytea` opaque encrypted envelope
- QR lookup: keyed digest
- Public Reference: security boundaryではない
- Staff/Admin role: Role Assignment tableがauthority

Least privilegeのため、QR token table、Payment tablesはPublic content queryから独立したtableとする。

---

# Part XV — Drizzle ORM Organization

## 55. Schema file organization

推奨構成:

```text
packages/db/
  src/
    schema/
      app-schema.ts
      common.ts
      public-content.ts
      identity.ts
      sales.ts
      orders.ts
      payments.ts
      entry-tickets.ts
      karaoke.ts
      goods.ts
      cross-functional.ts
      relations.ts
      index.ts
    transactions/
      profile.ts
      purchase-entry.ts
      purchase-karaoke.ts
      purchase-goods.ts
      payment-confirmation.ts
      checkin.ts
      handoff.ts
  drizzle/
    0001_extensions_and_app_schema.sql
    0002_core_tables.sql
    0003_constraints_and_indexes.sql
    ...
```

`app-schema.ts`:

```text
pgSchema('app')
```

を1回定義し、各tableは同じschema objectから生成する。

`common.ts` はID、public ref、timestamps、currency等の小さなhelperだけを持つ。Domain Stateをgeneric abstractionで隠さない。

## 56. Drizzle type mapping

- `bigint`: BigInt/lossless mode
- `uuid`: string UUID type
- `timestamptz`: timezone-aware Date / ISO conversion at repository boundary
- `date`: calendar date string
- `jsonb`: typed unknown / dedicated interface after runtime validation
- `bytea`: Buffer / Uint8Array
- State `text`: TypeScript literal union + DB CHECK

Drizzle relation declarationはquery convenienceであり、FK constraintの代替ではない。

## 57. SQL-only DDL

Drizzleの宣言だけに依存せず、次はmigration SQLをCanonicalとする。

- `CREATE EXTENSION btree_gist`
- Karaoke `EXCLUDE USING gist`
- partial unique indexes
- partial operational indexes
- composite constraint namesの明示
- schema / privilege REVOKE / GRANT
- Drizzleが当該versionで安全に表現できないgenerated column / CHECK

SQL-only DDLにはcommentで関連 `DB-*` / upstream Rule IDを記載する。

generated columnの式はIMMUTABLEでなければならない。`timestamptz` に時・分・秒だけからなる固定の経過時間の `interval` を足すgenerated column（§21の `payment_deadline_at`、§30の `hold_expires_at`）は、`AT TIME ZONE 'UTC'` を挟んで書く。日・月を含む区間（`interval '1 day'` 等）の加算は、現地の暦に従う元の式とUTCでの加算とで夏時間の切り替わりをまたぐと値が変わるため、この形で置き換えない（本仕様にそのようなgenerated columnはない）。generated columnの式はmigration SQLを正とする。

**DB-MIG-002:** Drizzle schemaとSQL-only migrationが同じconstraintを二重生成しない。

## 58. Database trigger policy

Business state transitionをDB triggerへ隠さない。

本仕様では次のためのBusiness triggerを採用しない。

- Order confirmation
- Inventory counter mutation
- Slot state mutation
- Ticket cancellation
- Check-in creation
- Notification generation

これらはHono service transactionで明示実行する。

Critical invariantはCHECK / UNIQUE / FK / EXCLUDE / partial uniqueとrow lockで防御する。

`updated_at` triggerも採用しない。

---

# Part XVI — Migration / Schema Evolution

## 59. Migration naming / ordering

Migration fileはDrizzleのmonotonic numeric prefixを保持し、意味のあるsnake_case名を付ける。

```text
0001_extensions_and_app_schema.sql
0002_public_identity_sales.sql
0003_orders_payments.sql
0004_ticket_qr_checkin.sql
0005_karaoke_constraints.sql
0006_goods_cross_functional.sql
```

実際の採番はrepositoryの最新migration番号から継続する。

新規環境では次順序を守る。

1. Extensions
2. `app` schema / privilege baseline
3. referenced parent tables
4. child tables
5. composite UNIQUE target constraints
6. FK
7. CHECK
8. partial indexes
9. GiST exclusion
10. privilege finalization

## 60. Evolution principles

Production schema evolutionはexpand → backfill → validate → contractを原則とする。

- 新column: nullable / safe defaultでexpand
- backfill: bounded batch
- `NOT NULL`: backfill完了後
- 大規模FK / CHECK: 必要なら `NOT VALID` で追加し後から `VALIDATE CONSTRAINT`
- index: production sizeに応じ `CREATE INDEX CONCURRENTLY` を利用
- rename: add new → dual read/writeが必要なら下流仕様と調整 → backfill → old remove
- destructive drop: downstream referenceがないことを確認した別migration

**DB-MIG-003:** confirmed financial / entitlement / check-in historyを失うdestructive migrationを通常deploymentへ含めない。

**DB-MIG-004:** State名変更・削除を単なるDB migrationで行わない。上流Canonical Owner変更が先である。

**DB-MIG-005:** migration rollbackはproduction dataを消すdown migrationへ依存せず、forward-fix migrationを基本とする。

## 61. Constraint rollout

既存dataへcritical constraintを追加する場合:

1. invariant scan queryを実行
2. violationがあればConsistency Review / data repair計画へ送る
3. 修復後constraint追加
4. constraintを有効化

Karaoke exclusionやactive Hold unique等を、既存違反を無視してapplication-onlyへ退避しない。

---

# Part XVII — Canonical DB Rules Summary

## 62. Critical physical invariants

| DB Rule | Physical guarantee | Main upstream trace |
|---|---|---|
| DB-ID-001〜003 | Internal ID / Public Ref分離、Owner-safe lookup | `AR-OWN-*`, `INV-010-08` |
| DB-AUTH-001 | Auth Subject → Business Profile最大1 | `AR-ID-*`, `BR-USR-001` |
| DB-AUTH-002 | RoleはBusiness DB authority | `AR-ROLE-*` |
| DB-AUTH-003 | 再select 0件を正常扱いしない | `AR-ID-*`, `REL-AUTH-005`, `REL-AUTH-009` |
| DB-MNY-001〜003 | integer money / amount limit / Stripe exact comparison | `BR-SAL-*`, `PAY-ORD-*`, `INV-010-09` |
| DB-ORD-001〜003 | Order purpose / source / snapshot integrity | `BR-ORD-*`, `DI-030-001〜003` |
| DB-ENT-001〜003 | Entry capacity / ticket source idempotency | `BR-TKT-*`, `DI-030-004` |
| DB-PAY-001〜008 | Active Checkout, Stripe IDs, Event / Refund dedupe, confirmation correlation | `PAY-CHK-*`, `PAY-WHK-*`, `PAY-IDM-*`, `PAY-RFD-*`, `PAY-CFM-015` |
| DB-TQR-001〜006 | Ticket source unique、QR active cardinality、Check-in max1 | `TQR-*`, `DI-030-007` |
| DB-KRK-001〜020 | Slot overlap、Hold max1、45m/5m/30m、Reservation/Ticket cardinality、no resale | `KRK-*`, `DI-030-005` |
| DB-GDS-001〜005 | Inventory non-negative、allocation / handoff exactly-once | `BR-GDS-*`, `DI-030-006` |
| DB-XFN-001〜004 | Notification independence / Review retention / Review対象のauth_subject限定 | `BR-NTF-*`, `PAY-REC-*`, `TQR-REC-*`, `KRK-REC-*` |
| DB-TXN-001〜004 | partial commit防止 / response loss retry | `DI-030-009`, `DI-030-012`, `INV-010-07`, `INV-010-10` |
| DB-IDM-001〜003 | Transport Idempotency replay記録（digestのみ、同一transaction、24時間） | `INV-010-10`, `SPEC-110` `API-IDM-001〜010` |

## 63. System Invariant traceability

| System Invariant | Database protection |
|---|---|
| `INV-010-01` Purchase情報を失わない | Order先行永続化、RESTRICT retention、Checkout Attempt / Review Case |
| `INV-010-02` Order二重確定禁止 | Order row lock + conditional state update + entitlement unique keys |
| `INV-010-03` Ticket二重発行禁止 | Entry `(order_item, ordinal)` unique、Karaoke `reservation_id` unique |
| `INV-010-04` Karaoke二重販売禁止 | GiST exclusion、Slot row lock、ACTIVE Hold partial unique、Reservation `slot_id` unique |
| `INV-010-05` QR Ticket二重利用禁止 | Ticket row lock + conditional VALID→USED + Check-in Ticket unique |
| `INV-010-06` Email失敗でrollbackしない | Notification Request分離 |
| `INV-010-07` Payment / entitlement部分確定禁止 | Purpose別Business Confirmation single transaction |
| `INV-010-08` Ownership / Role server-side | Auth Subject unique、Owner FK、Role Assignment table、owner indexes |
| `INV-010-09` Client price不採用 | DB price snapshot / integer amount / composite currency relation |
| `INV-010-10` external retry耐性 | Business Cause keys、Stripe unique IDs、Webhook event unique、partial uniques |

## 64. Functional Requirement traceability

- `FR-AUTH-*`: `business_profiles`, `role_assignments`, owner-safe relations
- `FR-TKT-*`: `entry_ticket_offerings`, `entry_sales_allocations`, `orders`, `order_items`, `entry_tickets`, `qr_tokens`, `entry_checkins`
- `FR-KRK-001〜032`: Karaoke sales config / scope / slots / holds / reservations / tickets / check-ins / GiST constraint
- `FR-GDS-*`: `goods`, `goods_inventory`, `goods_order_items`, `goods_sales_allocations`, `goods_handoffs`
- `FR-MYP-*`: Public Reference unique indexes + Customer / Owner indexes
- `FR-ADM-*`: state/time/admin search indexes、Role Assignment、Review Case relation
- `FR-STF-*`: Role Assignment、QR digest lookup、immutable Check-in / Handoff
- `FR-XFN-*`: transaction atomicity、Business Cause uniqueness、Review / Notification persistence

## 65. Domain Rule / Invariant traceability

| Group | Primary physical owner |
|---|---|
| `BR-USR-*` | Business Profile / Owner composite FK |
| `BR-SAL-*` | sales config + snapshot columns + capacity/inventory locks |
| `BR-ORD-*` | orders / order_items / purchase cause / conditional transition |
| `BR-TKT-*` | allocation counters + unique issuance unit |
| `BR-KRK-001〜024` | scope / exclusion / holds / reservation / ticket / no-resale transaction |
| `BR-GDS-*` | inventory counters / allocations / handoff unique |
| `BR-CHK-*` | ticket lock + check-in unique |
| `BR-XFN-*` | timestamptz / Asia-Tokyo interpretation / range semantics |
| `DI-030-001〜012` | Sections 16〜49のconstraint / transaction |

## 66. Authorization / Payment / Ticket / Karaoke traceability

- `AR-ID-*`: `business_profiles.auth_subject UNIQUE`
- `AR-OWN-*`: direct Owner / Customer FK + indexed owner-safe lookup
- `AR-ROLE-*`: `role_assignments`, active partial unique, last-admin advisory lock
- `AR-AZ-*`, `AR-FAIL-*`: DB accessはHono roleへ限定し、fail-closed queryを可能にする
- `PAY-ORD-*`: Order snapshot / purpose / amount fields
- `PAY-CHK-*`: Checkout Attempt / Binding / active partial unique / generated 30m deadline
- `PAY-WHK-*`: Event ID unique / processing state / minimal snapshot
- `PAY-CFM-*`: purpose-specific atomic confirmation transactions
- `PAY-FLR-*`: allocation/hold release conditional transitions
- `PAY-IDM-*`: Business Cause / external ID uniqueness
- `PAY-RFD-*`: Refund Record + live full refund partial unique
- `PAY-REC-*`: Review Case correlation
- `TQR-TKT-*`, `TQR-TOK-*`, `TQR-DSP-*`: Ticket / QR schema and owner relations
- `TQR-CHK-*`, `TQR-IDM-*`: immutable Check-in and Ticket lock
- `TQR-CAN-*`, `TQR-REC-*`: terminal state retention / Review relation
- `KRK-SCP-*`, `KRK-TIM-*`: Slot time / exclusion
- `KRK-GEN-*`: generation cause + exact unique + batch transaction
- `KRK-AVL-*`: `usage_start` indexes / current state query
- `KRK-HLD-*`: Hold generated expiry + partial unique
- `KRK-PAY-*`: generated Payment deadline + cross-table activation predicate
- `KRK-CFM-*`: confirmation unique relations
- `KRK-CAN-*`: cancellation transaction / no resale
- `KRK-EDT-*`: Slot row lock + exclusion
- `KRK-CHK-*`: reservation time snapshot / ticket expiry
- `KRK-IDM-*`, `KRK-REC-*`: current-state locks / Review relation
- `KRK-AZ-*`: Role/Owner table relations supporting Hono authorization

---

# Part XVIII — Acceptance Criteria

## 67. Database acceptance

実装は少なくとも以下を満たさなければならない。

1. Business tableは`app` schemaに存在し、Browser / Data API向けの実在roleとPUBLICへ直接write権限を与えない。旧Provider固有role名の存在を仮定しない。
2. Internal PKとPublic Referenceを分離する。
3. Auth SubjectはBusiness Profileへ最大1件だけ対応する。
4. Role AssignmentはACTIVE/REVOKED履歴を保持し、同一Profile/RoleのACTIVEは最大1件。
5. Moneyはinteger minimum unitでありfloating pointを使用しない。
6. absolute timeは`timestamptz`、business calendar dateは`date`で分離する。
7. Stateは上流名をそのままtext+CHECKで保存する。
8. Order Purposeとpurchase sourceの不一致をDB CHECK / composite FKで拒否する。
9. Order / confirmed entitlement / payment / webhook / refund / check-in historyをcascade deleteしない。
10. Entry capacityはrow lock + counter CHECK + allocation historyでover-saleを防ぐ。
11. Entry Ticketは `(Order Item, issuance ordinal)` で重複発行不可。
12. Stripe Session / PaymentIntent / Chargeは複数Orderへbind不可。
13. 1 OrderのActive Checkoutは最大1件。
14. Stripe Event IDは一意で、Webhook再送で二重効果を出さない。
15. 正常full refundは同一Orderへ重複してactive/succeededにできない。
16. QR digestは一意で、TicketごとのACTIVE Tokenは最大1件。
17. QR Token plaintextを保存しない。
18. Entry / Karaoke Check-inはTicketごとに最大1件。
19. Check-inはTicket `VALID -> USED` と同一transaction。
20. 同一Karaoke Scopeの `[usage_start, cycle_end)` overlapをGiST exclusionで拒否する。
21. Karaoke Slotは `usage_start < usage_end <= cycle_end`。
22. 同一SlotのACTIVE Holdは最大1件。
23. Hold expiryはDB上でacquired+45分として固定する。
24. Payment deadlineはBinding上でSession created+30分として固定する。
25. Karaoke Active CheckoutはPayment DeadlineがHold expiry-5分以下かつusage_end以下の場合だけ成立する。
26. Karaoke ReservationはOrder Item / Slot / Holdごとに最大1件。
27. Karaoke TicketはReservationごとに最大1件。
28. Reservation Customer / SlotはHold correlationと一致する。
29. Reservation cancellation後もSlotはSOLD、HoldはCOMMITTEDのまま。
30. CancellationとCheck-inはTicket VALIDを共通preconditionとして最大1winnerへ収束する。
31. Goods Inventoryはnegative / over-capacityにならない。
32. Goods HandoffはGoods Order Itemごとに最大1件で、COMPLETED retryは二重完了しない。
33. pure DB Business Transaction失敗時に部分Commitを残さない。
34. Deadlock / serialization failureをretryable DB errorとして識別可能。
35. Drizzleで表現できないEXCLUDE / partial index / privilege等をversioned SQL migrationで管理する。
36. Migrationが上流State / Business Ruleを独自変更しない。
37. Consistency ReviewがPayment / Hold / Reservation / Ticket / Goodsを相関して追跡できる。
38. SPEC-110がowner-safe detail、purchase start、status、availability、webhook、QR lookup、atomic check-in、admin search、recovery lookupを推測なしで実装できる。
39. Transport Idempotency replay記録は `app.idempotency_records` に、`(principal_profile_id, operation_id, key_digest)` のUNIQUEで保存され、raw key・応答body・Checkout URL・個人情報を保存しない。記録のINSERTは業務更新と同じtransactionで、INSERT失敗時は全体をrollbackする。保持期間は24時間で、Business APIは行をDELETEしない。
40. Profile relation不整合のConsistency Review Caseは `auth_subject` を対象として保存でき、`auth_subject` はreasonと組み合わせたCHECKで守られ、Business DBの外へ出ない。
41. `DB-TIM-004` の対象の表の行は、すべてのUPDATE文で `updated_at` をmillisecondへ切り捨てた表記でも前値より必ず進め、`expected_updated_at` との照合はmillisecondへ切り捨てた値で行う。照合するOperationを含むartifactは、対象の表をその式で更新しない旧artifactが稼働しうる環境へdeployせず、その式で更新しないartifactへrollbackしない（`DB-TIM-004`）。
42. Entry Check-inは、Ticketのlockの後に別の文で読み直した値で判定し、State更新・Check-in・成功のAuditを同じtransactionで確定する。並行するCheck-inでは1件だけが成立する。

---

## 68. 実装上の禁止事項

以下を禁止する。

- Browser / React SPAからBusiness Databaseへ直接write
- Public ReferenceをAuthorization credentialとして使用
- Client user IDをOwner FKとして採用
- Neon Auth metadataをOperational Role authorityとして使用
- PostgreSQL native enumへ上流Stateを閉じ込める
- float / double precisionでPayment amountを保存
- Stripe Event ID uniquenessなしでWebhook処理
- Stripe Session IDを複数Orderへ関連付け
- Karaoke overlapをSELECT後INSERTだけで防止
- ACTIVE Hold unique constraintなしでSlot競合を処理
- Reservation / Ticket / Check-in unique constraintなしでretryを処理
- QR Token平文を保存
- Check-inをTicket updateと別transactionでinsert
- Reservation cancellationでSlotをAVAILABLEへ戻す
- payment uncertainty中にKaraoke Slotを再販売
- financial Refund成功をDomain cancellation成功と同一視
- confirmed historyへ`ON DELETE CASCADE`
- DB triggerへOrder confirmation / Check-in / Inventory Business Logicを隠す
- SQL-only constraintをDrizzle schema外の手作業DB設定として管理
- MigrationでState名や30分/45分/5分等の上流Ruleを無断変更
- `app.idempotency_records` へraw `Idempotency-Key`、応答body、Checkout URL、個人情報を保存
- Transport Idempotencyのreplay記録をRedisや業務表ごとの列へ保存（`app.idempotency_records` だけに保存する）
- `app.idempotency_records` の行を、Business Profileの `FOR UPDATE` より前にINSERT（同じProfileへの逆順lockを避ける）

---

## 69. 下流仕様へのPhysical Boundary

### SPEC-110 API Specification

利用可能なprimitive:

- Auth Subject -> Business Profile unique resolution
- Owner-safe public_ref lookup
- purchase cause key persistence
- capacity / inventory / slot lock transaction
- Checkout Attempt / Payment Binding persistence
- webhook Event idempotency
- Transport Idempotency replay record（`app.idempotency_records`、`SPEC-110 §18.1`）
- Order confirmation transaction
- slot availability / 1-hour query indexes
- QR digest lookup
- Ticket lock + atomic Check-in
- admin / recovery indexes

API route、request/response、HTTP status、Hono RPC / Zod schemaはSPEC-110が定義する。

### SPEC-120 Email / Notification

`notification_requests` を現在のDomain persistenceとして使用し、provider / template / delivery attempt schemaはSPEC-120が必要に応じて追加する。

### SPEC-130 Admin / Staff

Role / owner / search index / mutation transactionを利用する。画面・検索filterの最終契約はSPEC-130が定義する。

### SPEC-140 Security

QR encryption key / HMAC key、DB credential、secret storage、encryption algorithm / rotation、network policyを定義する。

### SPEC-150 Reliability / Recovery

Retry count、backoff、reconciliation、Review Case解消Runbookを定義する。

### SPEC-160 Observability / Audit

本書のBusiness row IDs / actor / timestampsを参照可能なappend-only audit persistenceを追加する。Audit taxonomyはSPEC-160がCanonical Ownerである。

---

## 70. 上流仕様変更要求

本改訂で次の要求をCanonical本文へ取り込んだ。現在契約は本文を正とし、旧提案を別契約として実装しない。

| UCR | 状態 | Canonicalな解決先 |
|---|---|---|
| UCR-100-001 | INCORPORATED | §14.1の任意Display name、SPEC-110 `API-AUTH-002/004` |
| UCR-100-002 | INCORPORATED | §13.4のSponsor Logo、SPEC-110公開／管理API、SPEC-130 `PG-ADM-027` |
| UCR-100-003 | INCORPORATED | §§16〜19,24,39,47〜49の複合Purpose／source FK／原子Transaction |
| UCR-110-003 | INCORPORATED | §43.1 `app.idempotency_records`、§45.6、§47、§48、`DB-IDM-001〜003`、SPEC-110 §18.1 `API-IDM-003〜010` |
| UCR-180-001 | INCORPORATED | §13.5 初期データ（`DB-SEED-001〜007`）、`SPEC-180 §45.3` `INF-SEED-001〜006` |
| UCR-180-007 | INCORPORATED | §13.5 初期データの対象へGoods（Inventoryを含む）・Karaoke Sales Configuration・Exclusive Scope・Slotを追加、保留と対象ごとの状態（`DB-SEED-001〜005`、§48）、`SPEC-090` `KRK-GEN-001`、`SPEC-180 §45.3` `INF-SEED-003〜006` |
| UCR-100-004 | INCORPORATED | §14.1 `DB-AUTH-003`、§43 `auth_subject` / CHECK / `DB-XFN-004`、§48、§62、§67、SPEC-110 §61 Acceptance 49、SPEC-150 §66 Acceptance 53、SPEC-150 `REL-AUTH-009` / `REL-REC-016〜017`、SPEC-110 `API-AUTH-003` / `API-ADM-REC-007` / §49 |
| UCR-100-005 | INCORPORATED | §43.1 `app.idempotency_records` の `created_at` / `expires_at`（時刻を決める主体、Clientの範囲、時刻の列の保護を `app_api_runtime` の権限に求めないこと）、SPEC-170 §28.1 `TST-IDM-004` (1)、SPEC-170 §78 |
| UCR-100-006 | INCORPORATED | §21 `payment_deadline_at`・§30 `hold_expires_at` のgenerated columnの式（`AT TIME ZONE 'UTC'` を挟むIMMUTABLEな式）、§57 |
| UCR-100-007 | INCORPORATED | §8.4 `DB-TIM-003`（対象の表の除外）・`DB-TIM-004`（`expected_updated_at` を定めるOperationが更新する表の `updated_at` の式と照合の精度）、§67 Acceptance 41、SPEC-110 §10・§61 Acceptance 68 |
| UCR-030-002 | INCORPORATED | §13.5 `DB-SEED-003` の販売設定の `currency` の検証（入力の販売設定が1種類、作成する販売設定と当該Eventの既存の販売設定が同じ）、`SPEC-030` `BR-SAL-009`、`SPEC-180 §45.3` |
| UCR-030-003 | INCORPORATED | §40、§47、§48（支払前のOrder終端でGoods Order Itemを `PENDING_PAYMENT -> CANCELED`）。要求と理由は `SPEC-030` §28 |
| UCR-150-006 | INCORPORATED | §19、§40、§43、§48（解放の前のcounterの確認と、Caseの対象・`details`。列・CHECK・indexは変えない）。要求と理由は `SPEC-150` §67 |
| UCR-150-007 | INCORPORATED | §20（`provider_request_started_at` を記録する時点と、`NULL` の意味。列・CHECKは変えない）、§48（Attemptの作成・回復のlockの順。Pull Request #137 のレビュー）。要求と理由は `SPEC-150` §67 |
| UCR-150-008 | INCORPORATED | §43（Checkout Attemptの照合のCaseの対象FKと `details`。列・CHECK・indexは変えない）。要求と理由は `SPEC-150` §67 |
| UCR-150-011 | INCORPORATED | §43（Business Confirmation transactionで確定しない場合のCaseの対象FKと `details`。列・CHECK・indexは変えない）、§48（Entry Business Confirmationの行の、確定しない場合にcommitする範囲、rollbackする範囲、`COMMIT` の結果が不明な場合の参照先。v2.17.0 で反映の漏れを補った）。要求と理由は `SPEC-150` §67 |
| UCR-150-012 | INCORPORATED | §43（Webhookで確定へ進まない場合のCaseの対象FKと `details`、Payment Bindingへ解決できないSessionはCaseを作らないこと。列・CHECK・indexは変えない）、§48（Webhook Review recordingの行）。要求と理由は `SPEC-150` §67 |
| UCR-070-004 | INCORPORATED | §21 `DB-PAY-008`（`stripe_payment_intent_id`・`stripe_charge_id`・`payment_completed_at`・`stripe_receipt_url` を書くtransactionと値。列・CHECK・indexは変えない）。要求と理由は `SPEC-070` §55 |
| UCR-070-001 | INCORPORATED | §32（Karaokeの `expires_at <= slot.usage_end - 10分`、`expires_at <= hold_expires_at`、Stripeの `created` とDBの時計のずれの検証 `created >= 現在時刻 - 5分`。列・CHECK・generated columnの式は変えない）。要求と理由は `SPEC-070` §55 |
| UCR-110-020 | INCORPORATED | §43.1 `DB-IDM-002`、§48（`API-ORD-002` でProvider操作の前に記録を確定するtransactionの位置。列・CHECK・indexは変えない）。要求と理由は `SPEC-110` §66 |
| UCR-110-035 | INCORPORATED | §43（QR Tokenを復元できない場合のCaseの対象FKと `details`。列・CHECK・indexは変えない）、§48（Entry QR初回発行、復元不能のCaseの記録、QR Token rotationのtransaction）。要求と理由は `SPEC-110` §66 |
| UCR-080-001 | INCORPORATED | §26（Entry Check-inのlockの順、lockの後の再評価、Auditの同じtransaction）、§43（TicketとCheck-inの不整合のCaseの対象FKと `details`）、§47、§48、§67。列・CHECK・indexは変えない。要求と理由は `SPEC-080` §69 |
| UCR-030-005 | INCORPORATED | §15.1〜§15.3・§17 の名称のCHECK（`DB-SAL-003`。`ck_entry_ticket_offerings_name`、`ck_karaoke_sales_configurations_name`、`ck_goods_name`、`ck_order_items_item_name_snapshot`）、§13.5 `DB-SEED-003` の販売設定の名称の検証（trim後の値の保存）。要求と理由は `SPEC-030` §28 |
| UCR-030-006 | INCORPORATED | §9 `DB-MNY-003`（金額の上限のCHECK。`ck_entry_ticket_offerings_unit_amount_limit`、`ck_karaoke_sales_configurations_unit_amount_limit`、`ck_goods_unit_amount_limit`、`ck_order_items_unit_amount_limit`、`ck_order_items_line_total_amount_limit`、`ck_orders_total_amount_limit`）、§15.1〜§15.3・§16・§17の列の注記、§13.5 `DB-SEED-003` の販売設定の `unit_amount` の検証。要求と理由は `SPEC-030` §28 |
| UCR-030-008 | INCORPORATED | §13.1 のEventの名称のCHECK（`ck_events_name_single_line`。CR・LFを含まない）、§13.5 `DB-SEED-003` のEventの名称の検証。要求と理由は `SPEC-030` §28 |

既存の `UCR-130-005` は引き続き `DEFERRED_NONBLOCKING` であり、運用Indexの先取り追加は行わない。

### UCR-120-001 — INCORPORATED（SPEC-120起票）

- **Status:** `INCORPORATED`（`SPEC-120 v3.0.0`、本書 v2.13.0）。現在の契約は本文を正とし、本記録は経緯である。
- **内容:** Email ProviderをResendからZoho ZeptoMailに変えた（`SPEC-120` §61 `UCR-120-001`。プロジェクト所有者の決定、2026-11-17）。`DB-ARC-006` とlock順の節のnetwork callの例示を変えた。Email delivery support tableは `SPEC-120` §38〜§41 が所有する（`provider` のCHECKは `ZEPTOMAIL`、列 `provider_correlation_key`）。本書の表・制約は変えない。版はMINORとした（`SPEC-000` §7.2。利用者の決定、2026-12-09）。

### UCR-100-004

- **Status:** `INCORPORATED`。本改訂（SPEC-100 v2.5.0、SPEC-150 v2.3.0、SPEC-110 v2.12.0）で本文へ反映した（プロジェクト所有者の決定、2026-11-20。`SPEC-000` §8）。新しいerror code・state・Capability・Operation・indexは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-100 §14.1・§43・§48・§62・§67。SPEC-150 §18・§44・§55・§66 Acceptance 53、SPEC-110 §25・§48.5・§49・§61 Acceptance 49に関連する。
- 現在の仕様（改訂前）: `REL-AUTH-005` はBusiness Profile relationが壊れている場合にConsistency Reviewを求めるが、§43のCase表はProfileを指す列を持たず、CHECKは10個の対象FKのいずれかを要求するため、Profileが存在しない不整合のCaseを保存できなかった。`REL-REC-007` の `primary_public_ref` と `cause_discriminator` に当たる値がなく、`API-AUTH-003` には再selectが0件のときの応答がなく、`API-ADM-REC-007` にはこのreasonの収束条件がなかった。`DB-AUTH-001` は再selectを別の文で行うことを明記していなかった。
- 要求する変更: (1) Case表に `auth_subject uuid NULL`（FKなし）を追加し、CHECKを「対象FKまたは `auth_subject` の少なくとも1つ」とし、`auth_subject` はreason `AUTH_PROFILE_RELATION_INCONSISTENT` のときだけ、かつ必須とする（`DB-XFN-004`）。(2) 再selectを別の文とし、0件を観測したtransactionではProfileを作らない（`DB-AUTH-003`）。(3) Caseを同じtransactionでcommitしてから `409 CONSISTENCY_REVIEW_REQUIRED` を返す（`REL-AUTH-009`、`API-AUTH-003`）。(4) dedupe_keyを `r150:AUTH_PROFILE_RELATION_INCONSISTENT:auth_subject:<auth_subject>:epoch-<n>` とする（`REL-REC-016`）。(5) 収束条件を「Profileがちょうど1行、またはIdentity不存在」とする（`REL-REC-017`）。(6) detailsは `{}` とする。
- 理由: 再selectの0件は、Business APIがBusiness Profileを削除せず（§12、`DB-FK-004`）`auth_subject` を更新しないため、out-of-bandな操作か不具合でしか起きない。`REL-AUTH-005` の追跡を可能にするには、Profileが消えても残る対象が要る。HMAC指紋（`SPEC-160` §11）はIdempotency判定・Business Cause生成に使えず（`OBS-COR-005`）、key rotation後に再計算できず（`OBS-COR-006`）、不可逆のため `REL-REC-010` の再取得ができないので採らない。全FK nullを許す案は、dedupeと再取得の手がかりがないので採らない。raw Auth Subjectは既に `business_profiles` に保存されている値で、Business DBの外へ出さない。
- 変更しない場合の影響: `API-AUTH-003` の実装が0件を500にする（`REL-AUTH-005` に反する）か、仕様にないCaseの形を推測で作る。
- 影響を受ける可能性がある仕様書: SPEC-150、SPEC-110（本改訂で反映）。SPEC-060（§16.3で既にFail Closedと追跡を要求。変更不要）、SPEC-130（§61で既にAuth Subjectを表示しない。変更不要）、SPEC-140（`SEC-PII-002` と整合。変更不要）、SPEC-160（Profile未解決時の相関は既存の§11指紋、reason codeは既存の `BUSINESS_PROFILE_INCONSISTENT`。変更不要）、SPEC-170（Test Case IDとmanifestは実装のWork Planが `SPEC-170` §5 に従って割り当てる。本文の変更は不要）、SPEC-180（§22.2の権限で足りる。変更不要）、SPEC-200（`ACC-GEN-004`。変更不要）
- 範囲外として残す事項: Profileが消えたIdentityが再度provisionすると新しいProfile（新しい `public_ref`、`display_name` はnull）になる。Profileが削除された場合、そのProfileを参照する業務履歴はRESTRICT FKにより存在しえない（制約を無効化した操作を除く）。一方、`auth_subject` がout-of-bandに変更（UPDATE）された場合、旧Profileは別のAuth Subjectに結び付いたまま残り、元のAuth Subjectの再provisionで `REL-REC-017` (i) が成立してCaseをresolveできるが、旧Profileの誤った結び付きは本Caseでは検出・追跡されない。その検出と追跡は本UCRの範囲外とする。Identityが存在し再provisionされないCaseは `REL-REC-017` の収束条件を満たさず、resolveできないままunresolvedで残り、`SPEC-160` `OBS-ALT-023` / `OBS-ALT-024` のaging alertの対象のままとなる（alertは本改訂で変更しない）。0件を観測した後のtransaction retryで同じrequestが201になりうる点は `REL-AUTH-009` に注記した。実装（Case表、`review-case.ts`、`API-AUTH-003`、`API-ADM-REC-007`）は後続のPRで行う。

### UCR-100-005

- **Status:** `INCORPORATED`。本改訂（SPEC-100 v2.5.1、SPEC-170 v2.9.1）で本文へ反映した（プロジェクト所有者の決定、2026-11-21。`SPEC-000` §8）。§43.1 の文言の明確化であり、表の列・型・既定値・CHECK・index、`DB-IDM-001`〜`DB-IDM-003`、`SPEC-180` §22.2 の権限は変えていない。新しいerror code・state・Capability・Operation・index・trigger・DB関数・roleは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-100 §43.1（`app.idempotency_records` の `created_at` / `expires_at`）。`DB-IDM-003`、SPEC-170 §28.1 `TST-IDM-004` (1) に関連する。
- 現在の仕様（改訂前）: §43.1 は「`expires_at` はgenerated columnにせず、既定値とCHECKで固定する（`created_at` と同じ `transaction_timestamp()` から求め、Clientが任意の `expires_at` をINSERT / UPDATEできない）」としていた。一方 `DB-IDM-003` は、期限切れの行の再利用で `created_at` と `expires_at` を条件付きの `UPDATE` で更新することを求めるため、`app_api_runtime`（`SPEC-180` §22.2）はこの2列をUPDATEできる。「Client」にDB roleを含めて読むと、runtimeは `ck_idempotency_records_expiry` を満たしたまま2列を一緒に動かせるので、この保証はDBの権限では実装できなかった。§58 はBusiness triggerと `updated_at` triggerを採らず（`DB-TIM-003`）、§43.1 は時刻を既定値とCHECKで決めていた。SPEC-170 `TST-IDM-004` (1) の「CHECKで固定され、任意の値をINSERT / UPDATEできない」にも同じ読み方の余地があった。
- 要求する変更: (1) 「Client」を、HTTPのClientと、Business API（Hono repository）の中で記録を書くコードの呼出し側と明記する。記録を書くコードは時刻を入力に取らず、`created_at` を `transaction_timestamp()`、`expires_at` をその24時間後とする。CHECKは両者の関係を固定する。(2) 時刻の列の保護を `app_api_runtime` のDB権限に求めない（保証しない）ことを明記する。INSERTの権限は時刻の列を除いた列単位にしてよい（必須ではない）。(3) SPEC-170 `TST-IDM-004` (1) の括弧を、CHECKが関係を固定すること、DB権限で時刻の列が守られることを期待値にしないことに合わせる。(4) 期限がずれた場合に失われる保証（replayと `409 IDEMPOTENCY_KEY_REUSED`）と、二重の業務効果をDomain側が防ぐ範囲（同一Business Causeの一意性があるOperation）を明記する。
- 理由: `DB-IDM-003` と両立するDB権限の手段がない（UPDATEの権限を列単位にしても、時刻の2列を含む）。DB側で時刻を決めるtriggerは §58 と `DB-TIM-003` の方針（Business logicをtriggerへ隠さず、invariantはCHECK等で守る）に反し、SECURITY DEFINERのDB関数や新しいroleは仕様にないobjectを増やす。期限が早まると、その範囲でreplayと `409 IDEMPOTENCY_KEY_REUSED` の保証が失われ、遅れると24時間を過ぎた同じkeyの要求がreplayまたは `409` になる（SPEC-110 `API-IDM-006`）。早まる場合の影響は記録の喪失・未作成と同じ種類で、Domain側に同一Business Causeの一意性があるOperationでは、Domain Business Cause / DB uniqueが二重の業務効果を防ぐ（SPEC-110 `API-IDM-001`、`API-IDM-010`、SPEC-170 `TST-IDM-008`）。その一意性がないOperationでは、早まった範囲の同じkeyの再送が別の要求として処理されうる。記録は補助であり、この影響は記録が失われた場合について仕様が既に認めている範囲を超えない。`app_api_runtime` は業務表そのものもUPDATEできる（`SPEC-180` §22.2）ので、この表の時刻の列だけを権限で守っても防御は強くならない。
- 変更しない場合の影響: 現在の文言は実装できない保証を求めるため、実装は文言に反したままになるか、仕様にないtrigger・DB関数・roleを推測で足すことになる。レビューで同じ指摘が繰り返される（PR #84 への外部レビュー）。
- 影響を受ける可能性がある仕様書: SPEC-170（本改訂で §28.1 `TST-IDM-004` (1) と §78 へ反映。`TST-IDM-008` はDomain側の保護の範囲を本節と同じに定めるので変更不要）。SPEC-110（§18.1 `API-IDM-008` は「作成時刻から24時間」、`API-IDM-006` 1 は再利用で作成時刻を更新するとだけ定め、時刻を決める主体と手段を定めないので変更不要。`API-IDM-010` は本節が期限のずれの影響の根拠として引く範囲を既に定めるので変更不要）、SPEC-180（§22.2 の「Business APIに必要なSELECT / INSERT / UPDATE」は列単位のINSERTも含むので変更不要）、SPEC-140（§39 のexplicit table / sequence privilegeと整合し変更不要）、SPEC-150（この表の時刻に触れないので変更不要）、SPEC-190（変更不要）、SPEC-200（`ACC-GEN-004`。変更不要）
- 範囲外として残す事項: 実装（`app.idempotency_records` のmigration、記録を書くHono repositoryのコード、INSERTの列単位の権限を採るかどうか、関係するTest）は後続のPRで行う。

### UCR-100-006

- **Status:** `INCORPORATED`。本改訂（SPEC-100 v2.5.2）で本文へ反映した（プロジェクト所有者の決定、2026-11-22。別の仕様PRを実装PRより先に出すことを選んだ。`SPEC-000` §8）。generated columnの式の物理表現の修正であり、値（Checkout Session作成の30分後、Hold取得の45分後）、列名・型・NOT NULL、§67 Acceptance 23・24、`DB-KRK-006`、§32の条件は変えていない。新しいerror code・state・Capability・Operation・index・trigger・DB関数・roleは追加していない。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-100 §21（`app.payment_bindings.payment_deadline_at`）、§30（`app.karaoke_holds.hold_expires_at`）、§57。§8.1 `DB-TIM-001`、§32、§67 Acceptance 23・24に関連する。
- 現在の仕様（改訂前）: §21は `payment_deadline_at timestamptz GENERATED ALWAYS AS (checkout_session_created_at + interval '30 minutes') STORED`、§30は `hold_expires_at timestamptz GENERATED ALWAYS AS (hold_acquired_at + interval '45 minutes') STORED` としていた。PostgreSQLのgenerated columnはIMMUTABLEな式しか受け付けず、`timestamptz + interval` の演算子はsessionの `TimeZone` に依存するSTABLEな関数なので、どちらの式もPostgreSQL 17で `ERROR: generation expression is not immutable` になり、表を作れなかった（`postgres:17` で確認）。
- 要求する変更: (1) §21の式を `((checkout_session_created_at AT TIME ZONE 'UTC') + interval '30 minutes') AT TIME ZONE 'UTC'`、§30の式を `((hold_acquired_at AT TIME ZONE 'UTC') + interval '45 minutes') AT TIME ZONE 'UTC'` とする。(2) 両節に、式の理由、値が元の式と一致すること、列の型が `timestamptz` のままであること、`IntervalStyle` が既定の `postgres` のときの `pg_get_expr` の出力（§21は `(((checkout_session_created_at AT TIME ZONE 'UTC'::text) + '00:30:00'::interval) AT TIME ZONE 'UTC'::text)`、§30は `(((hold_acquired_at AT TIME ZONE 'UTC'::text) + '00:45:00'::interval) AT TIME ZONE 'UTC'::text)`）と、その表記が `IntervalStyle` に依存すること（`iso_8601` では `'PT30M'` / `'PT45M'`）を記載する。(3) §57に、generated columnの式はIMMUTABLEでなければならず、`timestamptz` に時・分・秒だけからなる固定の経過時間を足す場合は `AT TIME ZONE 'UTC'` を挟むこと、日・月を含む区間はこの形で置き換えないこと、式はmigration SQLを正とすることを記載する。
- 理由: `AT TIME ZONE 'UTC'`（`timestamptz` から `timestamp` へ、またその逆）と `timestamp + interval` はIMMUTABLEなので、式全体がIMMUTABLEになる。30分・45分は日・月を含まない固定の経過時間であり、UTCには夏時間もoffsetの変更もないため、sessionの `TimeZone` が何であっても、すべての入力で元の式と同じ値になり、microsecondも保たれる（`postgres:17` で、両方の式について、`TimeZone` が `Asia/Tokyo`・`America/New_York`・`Europe/Berlin` の場合、夏時間の切り替わりの前後、`infinity` / `-infinity` で元の式と一致することを確認）。途中の `timestamp without time zone` の値は式の中だけにあり保存しないので、`DB-TIM-001` に当たらない。他の案は採らない。generated columnをやめて通常の列とCHECKにする案は、`DB-KRK-006` と §32 が定めるgenerated columnによる固定を変え、APIが期限の値を書く経路を増やす。式を直せばgenerated columnのまま同じ値を固定できる。triggerで求める案は §58 に反する。IMMUTABLEと宣言したDB関数で包む案は、仕様にないDB objectを増やし、STABLEな演算をIMMUTABLEと偽る。
- 変更しない場合の影響: §21・§30の表をmigrationで作れない。実装は仕様と異なる式を推測で使うか、generated columnをやめて §32・§67 Acceptance 23・24の「DB上で固定」を満たせなくなる。PR #92（PR-L1-1a、migration 0006）は §21に本UCRの式をすでに使っており、本UCRの反映を前提とする。
- 影響を受ける可能性がある仕様書: SPEC-070（Payment Deadlineを作成の30分後と定めるだけで式を定めないので変更不要）、SPEC-090（Holdの45分を定めるだけで式を定めないので変更不要）、SPEC-110（§28の `hold_expires_at=acquired+45m` generatedは値の記述なので変更不要）、SPEC-170（generated columnの式を定めないので変更不要。Test Case IDとmanifestは実装のWork Planが `SPEC-170` §5 に従って割り当てる）、SPEC-180（`INF-HLT-006` のrequired catalogは実装のmigrationから作る記録であり、本文に式を書かないので変更不要）、SPEC-200（変更不要）。ほかの仕様書に `+ interval '30 minutes'` / `'45 minutes'` をgenerated columnとして書いた箇所はない。
- 範囲外として残す事項: 実装（`app.payment_bindings` のmigrationとDrizzle schemaはPR #92（PR-L1-1a）、`app.karaoke_holds` はPR-GK-2）とそのTestは、それぞれの実装PRで行う。

### UCR-100-007

- **Status:** `INCORPORATED`。本改訂（SPEC-100 v2.14.0、SPEC-110 v2.31.0）で §8.4 `DB-TIM-003`・`DB-TIM-004`、§67 Acceptance 41、SPEC-110 §10・§61 Acceptance 68へ反映した（`SPEC-000` §8）。プロジェクト所有者が決めたのは次の5点である（(i)〜(iv) は2026-12-26、(v) は2026-12-27）。(i) Event・FAQ・Announcement・Sponsor Logo・販売設定の管理に共通の1本とすること（PR-L2-5d（Sponsor Logoの管理）の計画で見つかった）。(ii) 更新の式と、millisecondへ切り捨てた値での照合。(iii) 対象の表では、`expected_updated_at` を受け取らない文（購入・解放のcounterの更新など）にも同じ式を求めること（内部レビューの指摘への対応）。(iv) `expected_updated_at` を §10 のcanonical形式だけで受けること。(v) 照合するOperationを含むartifactのdeployとrollbackの条件（Pull Request #178 の自動レビューの指摘への対応）。対象の表とOperationの列挙は、`SPEC-110` の現在の本文から作成者が読み取ったものである。表の列・型・既定値・CHECK・indexは変えていない。新しいerror code・state・Capability・Operation・trigger・DB関数は追加していない。版はMINORとした（`SPEC-000` §7.2）。既存の実装の文（範囲外 (1)）の変更を求めるが、APIの形・error code・Stateは変えず、`expected_updated_at` を照合するOperationは本改訂の時点で実装されていないためである。現在の契約は本文を正とし、以下の要求はその経緯の記録である。
- 対象: SPEC-100 §8.4（`DB-TIM-003` の除外、`DB-TIM-004` の新設）、§67。SPEC-110 §10、§47.1（Sponsor Logoの「`updated_at` は必ず前値より進め」）、§61。Bodyに `expected_updated_at` を定めるOperationは、`API-ADM-CNT-002`、`API-ADM-CNT-020`、`API-ADM-CNT-021`、`API-ADM-GDS-004`、`API-ADM-GDS-005`、`API-ADM-ENT-SALES-003`、`API-ADM-KRK-SALES-003` の7つである。FAQ・Announcementの管理（`API-ADM-CNT-005`〜`016`）は本改訂の時点ではBodyに `expected_updated_at` を定めないので対象外であり、`SPEC-110` が定めた時点で対象になる。
- 現在の仕様（改訂前）: `DB-TIM-003` は、mutable rowの `updated_at` をHono repositoryが同一UPDATE文で `transaction_timestamp()` へ更新すると定める。一方 SPEC-110 §47.1 は、Sponsor Logoの各変更の `updated_at` を必ず前値より進め、同じtimestampで別の変更を識別不能にしないと定める。`transaction_timestamp()` はtransactionの開始時刻であり、行のlockを待ったtransactionや同じmicrosecondに始まったtransactionでは前値より進むことを保証しない。また、応答の `updated_at` と要求の `expected_updated_at` はSPEC-110 §10 のmillisecondの形式であるのに対し、列はmicrosecondの精度であり、両者を比べる精度が定められていなかった。microsecondのまま比べると、Clientが受け取った `updated_at` をそのまま送っても一致しない。`expected_updated_at` の受け付ける形式も、operationにより「optional datetime」などとあるだけで、millisecondより細かい桁の扱いが定まっていなかった。
- 要求する変更（決定）:
  1. 対象の表（`DB-TIM-004`）の行は、すべてのUPDATE文で `updated_at` を `greatest(transaction_timestamp(), date_trunc('milliseconds', 更新前のupdated_at) + interval '1 millisecond')` とする。`expected_updated_at` を受け取らない文（購入・Hold・解放・確定によるcounterの更新）も含む。
  2. `expected_updated_at` との照合は、列をmillisecondへ切り捨てた値（`date_trunc('milliseconds', updated_at)`）と要求の値の一致で行う。
  3. `expected_updated_at` は §10 のcanonical形式（`YYYY-MM-DDTHH:mm:ss.sssZ`）だけで受け、それ以外は `400 VALIDATION_FAILED` とする。
  4. 応答の絶対時刻は、列の値をmillisecondへ切り捨てて表す（SPEC-110 §10。四捨五入しない。既存の実装が使うnode-postgresの `timestamptz` の既定のparser、`new Date(text)`、PostgreSQLの `to_char(..., 'MS')` はいずれも切り捨てである）。
  5. 列はmicrosecondのまま保存する。対象の表でない行は `DB-TIM-003` のままとする。
  6. `expected_updated_at` を照合するOperationを含むartifactは、稼働中の旧artifactとrollback先のartifactがすべて1の式で対象の表を更新する（または更新しない）環境にだけdeployする。満たさない環境では、1の式に変えた版を先にreleaseし、旧artifactのprocessが停止した後に照合するOperationを含む版をreleaseする。照合するOperationを含む版をreleaseした環境では、1の式で更新しないartifactへrollbackしない。
- 理由: 1は、triggerを使わず同一UPDATE文で時刻を決める `DB-TIM-003` の趣旨と、Clientの時刻を権威にしない `DB-TIM-002` の趣旨を保ったまま、§47.1 の「必ず前値より進め」を満たす。1を対象の表のすべての文に求めるのは、次の上書きを防ぐためである。millisecondで照合する場合、行のlockを待った購入の文が `transaction_timestamp()`（管理の更新より前の時刻）を書くと、`updated_at` のmillisecondの表記が前の値へ戻り、古い値を持つ管理者の要求が一致して、他の管理者の変更を上書きする（lost update）。microsecondで照合していればこの経路はなかったので、2を採る以上1は対象の表の全ての文に要る（`SPEC-000` §16 の「データ損失の防止」）。2と4により、Clientが受け取った値をそのまま送れば一致し、受け取った後に行が更新されていれば一致しない。3は、millisecondより細かい桁を持つ値の扱い（JavaScriptの `Date` は切り捨て、PostgreSQLの `timestamptz` へのcastは丸め）で実装が分かれないようにする。Clientは受け取った値をそのまま送るので、3で困らない。`date_trunc` のmillisecondの切り捨ては、sessionの `TimeZone` に依存しない（offsetは秒の単位であるため）。同じmillisecondの中に更新が集中すると、更新のたびに最低1 millisecond進むため、`updated_at` が実時刻より先へ進むことがある。対象の表の `updated_at` を現在時刻と比べる規則は本改訂の時点でないが、そのような規則を作るときはこの性質を考慮する。6は、`SPEC-180` §45.2 手順8〜10の間に旧API・旧Workerが新APIと並んで稼働し続け、rollbackでも旧artifactが動きうるためである。1の式に変えない旧artifactの文が `transaction_timestamp()` を書くと、1を全ての文に求めた理由と同じ上書きが起きる。同じPRで文の修正と照合の公開を行っても、deployの間の旧artifactはこの経路を残す（Pull Request #178 の自動レビューの指摘）。
- 検討した別案: (B) 列をmillisecondへ丸めて保存する（INSERT・UPDATEとも `date_trunc('milliseconds', ...)`）。`created_at` の既定値（`DB-TIM-002`）と精度が揃わず、既存の表の既定値を変えることになるので採らなかった。(C) `DB-TIM-003` のまま `transaction_timestamp()` を使い、まれに前値より進まない場合を受け入れる。§47.1 に反するので採らなかった。(D) 1を `expected_updated_at` を受け取るOperationの文だけに求め、counterの更新は `DB-TIM-003` のままとする。上の理由のlost updateの経路が残るので採らなかった（内部レビューの指摘）。(E) 3の代わりに任意の桁数を受け、小数部の4桁目以降に0でない数字があれば不一致とする。判定を10進表記で行う必要があり、実装が分かれやすいので採らなかった。
- 変更しない場合の影響: `updated_at` の式と照合の精度を実装者が決めることになり、Event・FAQ・Announcement・Sponsor Logo・販売設定・Goodsの管理の各作業で挙動が分かれうる。同じmillisecondの2回の変更をClientが区別できず、§47.1 を満たせない。
- 影響を受ける可能性がある仕様書: SPEC-110（本改訂で §10 と §61 Acceptance 68へ反映。§47.1 は本規則で満たされるので本文の変更は不要。`API-ADM-GDS-005` 等の「optional datetime」は §10 の形式に従う）、SPEC-130（管理画面は受け取った `updated_at` を送る。変更不要）、SPEC-170（Test Case IDとmanifestは実装のWork Planが割り当てる。本文の変更は不要）、SPEC-200（変更不要）。
- 範囲外として残す事項: (1) 既存の実装のうち、対象の表を `updated_at = transaction_timestamp()` で更新する文（`packages/db/src/transactions/entry-purchase.ts` の `app.entry_ticket_offerings` / `app.goods_inventory` のcounterの更新、`order-release.ts` のcounterの解放）の修正。対象の表に `expected_updated_at` の照合を最初に公開する実装PR（現在の計画ではPR-L2-6の `API-ADM-ENT-SALES-003`。`app.goods_inventory` は `API-ADM-GDS-005` の実装PR）が、その公開より前か同じPRで行う。それまで、その表の `expected_updated_at` を照合するOperationを公開しない。同じPRで行う場合も、deployとrollbackは `DB-TIM-004` の条件に従う（修正前の文を含む旧artifactが稼働しうる環境では、文の修正を先にreleaseする）。本改訂の時点で未mergeの変更（PR-L1-4b（Pull Request #174）の確定による `app.entry_ticket_offerings` の `committed_quantity` の更新など）も対象の表を更新するので、同じ扱いとする。これらの修正では、`traceability/rule-code-map.json` に `DB-TIM-004` を対応付ける（`SPEC-170` §9）。(2) `API-ADM-GDS-003` の応答の `updated_at` が `app.goods` と `app.goods_inventory` のどちらの行のものか（`API-ADM-GDS-004` と `005` が送る値）。改訂前からの曖昧さであり、Goodsの管理の実装の作業で決める。(3) 各Operationの実装（UPDATE文とTest）は、それぞれの実装PRで行う。
