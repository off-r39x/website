---
spec_id: SPEC-030
title: Domain Model and Business Rules
version: 2.8.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-020
related_specs:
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
  - SPEC-170
  - SPEC-200
---

# 030 Domain Model & Business Rules

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるDomain Model、Aggregate境界、Entity間関係、業務状態、状態遷移、Business Rule、Domain Invariantを定義する。

本書は `SPEC-010 System Overview` のSystem Boundary・System of Record・System Invariantと、`SPEC-020 Functional Requirements` の `FR-*` を変更または弱化せず、Order、Ticket、Karaoke、Goods、Check-in、Notification等の後続仕様が共通して参照するCanonicalなDomain Ruleへ変換する。

本書がCanonical Ownerとなるのは、少なくとも以下である。

- Domain Entity / Aggregate / Value Object / Configurationの論理的な存在と意味
- Entity間のCardinality、所有関係、参照関係
- 業務状態の名称と意味
- Domain-levelの許可状態遷移・禁止遷移
- 販売数量、購入制限、在庫、Karaoke Slot排他、所有権、受け渡し、Check-in等のBusiness Rule
- 同一支払、同一権利、同一在庫、同一Slot、同一Check-inを重複確定させないDomain Invariant
- `FR-*` および `INV-010-*` とのTraceability

本書はDatabase Table / Column / Index / SQL、API Endpoint / HTTP Status、Stripe Event名・Checkout Session field、QR Token形式、Karaoke holdの具体秒数、画面Layout等を定義しない。これらは各下流Canonical Ownerへ委譲する。

## 2. 適用範囲

本書は以下のDomainへ適用する。

- Event / Public Information
- User / Business Profile / Ownership
- Sales Configuration
- Order / Order Item
- Entry Ticket販売・発行・利用権
- Karaoke Slot / Hold / Reservation / Karaoke Ticket
- Goods / Inventory / Goods Handoff
- Entry Check-in / Karaoke Check-in
- Notification Request
- 上記に共通する時刻、金額、数量、所有権、状態遷移、冪等性、回復可能性

本書は、イベント開催日時、会場、実価格、実販売数量、実在庫数等の外部事実を固定しない。これらは本書で定義するConfigurationまたはEntityが保持する値として扱う。

## 3. 前提・依存仕様

本書は以下へ依存する。

- `SPEC-000 Specification Governance`: Canonical Owner、依存関係、時刻・金額・識別子、Upstream Change Request等のガバナンス
- `SPEC-010 System Overview`: Actor、System Boundary、System of Record、主要Data Flow、Security Principle、`INV-010-*`
- `SPEC-020 Functional Requirements`: 完成システムの `FR-*`

本書のDomain Entityは、Neon PostgreSQLがBusiness Databaseであること、および業務状態のSystem of Recordであることを前提とする。一方、Neon Auth IdentityのCredential状態はNeon Auth、外部決済処理の権威ある結果はStripeが保持するという上流の責務分離を維持する。

## 4. Canonical Domain Terms

本書は上流仕様のCanonical Termsを継承し、以下を追加する。

| Term | Canonicalな意味 |
|---|---|
| Business Profile | Neon Auth Identityと1対1で対応し、業務データ上の本人・所有者を表すEntity |
| Event | 本Webシステムが扱う対象イベントの業務上のルート情報 |
| Entry Ticket Offering | Entry Ticketとして販売する種別と販売条件を表すConfiguration Entity |
| Sales Period | 新規購入を許可する日時範囲。開始を含み終了を含まない半開区間 |
| Purchase Limit | 同一Business Profileに許可する購入数量上限のRule |
| Order | 一回の決済対象となる購入取引の内部記録。外部決済へ遷移する前に必ず存在する |
| 複合Order | Entry Ticket Order ItemとGoods Order Itemの両方を含むOrder。Purposeは `ENTRY_GOODS_PURCHASE` |
| Cart | Entry Ticket OfferingとGoodsの参照と数量だけをBrowserに一時保持する購入前の利用者補助。Domain Entityではなく、Business Databaseへ保存せず、販売確保も行わない |
| Sponsor Logo | 協賛者の表示名、画像、任意のリンク先、表示順、公開状態を持つ公開情報Entity |
| Order Item | Order内の購入対象明細。Entry Ticket、Karaoke、Goodsのいずれか1種類の購入対象へ結び付く |
| Sales Allocation | 支払確定前に有限数量を排他的に確保する論理的な割当。Entry TicketとGoodsで使用する |
| Entry Ticket | 1名分のイベント入場権を表す独立した権利Entity |
| Karaoke Slot | Karaokeの排他的販売・利用単位。利用時間と整備時間を含む占有区間を持つ |
| Karaoke Hold | 支払確定前に1つのKaraoke Slotを1 Customerの購入試行へ排他的に一時確保した状態を表すEntity |
| Karaoke Reservation | 支払確定によって成立した、特定Karaoke Slotを利用するCustomerの予約権 |
| Karaoke Ticket | Karaoke Reservationの当日受付に用いる、Reservationごとの一回利用権 |
| Goods | 販売対象の商品定義 |
| Goods Inventory | Goodsの販売可能数量と確保・確定販売の整合性を支えるDomain概念 |
| Goods Order Item | Goodsを購入するOrder ItemのDomain subtype |
| Goods Handoff | 確定済みGoods Order Itemの会場受け渡し状態を表すEntity |
| Entry Check-in | Entry Ticketの一回利用が成立したBusiness Event |
| Karaoke Check-in | Karaoke Ticketの一回利用が成立したBusiness Event |
| Notification Request | 確定済みBusiness Transactionから分離して作成される、再試行可能な通知送信要求 |
| Domain Trigger | 外部サービスやAPI実装に依存しない、業務上の状態遷移原因 |

同一概念について、本書では上記名称を使用する。`booking`、`reservation purchase` 等の別名を新たなDomain名として導入しない。

## 5. Domain設計原則

### 5.1 System of Record

`Order`、`Order Item`、`Entry Ticket`、`Karaoke Slot`、`Karaoke Hold`、`Karaoke Reservation`、`Karaoke Ticket`、`Goods Inventory`、`Goods Handoff`、`Check-in`、`Notification Request`等の現在の業務状態はBusiness DatabaseをSystem of Recordとする。

外部決済結果を業務状態へ反映する場合も、外部側の状態だけを直接利用者権利として扱わず、本書の状態遷移がBusiness Databaseへ成立した後の状態をCanonicalな業務状態とする。

### 5.2 Aggregateを越える不変条件

本書の重要な購入確定操作は複数Aggregateへまたがる場合がある。後続仕様は、次のいずれかを満たさなければならない。

1. 1つのDatabase Transactionで同時に成立させる。
2. 外部Service等の理由で単一Transactionに含められない場合、再試行・再同期可能な追跡状態を残し、利用者へ中途半端な確定権利を提示しない。

### 5.3 Client値はDomain Authorityではない

price、purchase quantity、role、payment result、inventory、slot availability、owner identifier等、Clientから送信可能な値はDomain Authorityではない。Domain Ruleの判定は、認証済みIdentityとBusiness Database上の現在状態、および検証済みの外部権威情報を用いる。

### 5.4 正規の複数権利と重複生成を区別する

数量2のEntry Ticket購入から2枚のEntry Ticketが生成されることは正規である。同じ数量単位から同一権利を2回生成することが重複発行であり禁止される。

この区別を成立させるため、数量購入はDomain上で購入数量単位を一意に識別可能でなければならない。DB上の具体的なキー表現は `SPEC-100` が定義する。

### 5.5 所有権は権利状態と分離する

Owner / Customerの帰属と、権利が `VALID`、`USED`、`CANCELED` 等のどの状態にあるかは別概念である。権利が取消済みになっても、その履歴上の所有者を別人へ付け替えない。

### 5.6 Ticket譲渡は存在しない

上流仕様にTicket譲渡Capabilityは存在しないため、本書はEntry Ticket、Karaoke Reservation、Karaoke Ticket、Goods購入の通常の所有権移転を定義しない。所有権変更は通常操作として禁止する。将来譲渡を追加する場合は上流Requirement変更が必要である。

## 6. Domain Model概要

### 6.1 Aggregate一覧

| Aggregate / Entity | 種別 | 主責務 |
|---|---|---|
| Event | Aggregate Root | イベント基本情報と公開情報の所属先 |
| FAQ Item | Entity | 公開FAQの質問・回答・公開状態 |
| Announcement | Entity | お知らせ本文と公開状態 |
| Sponsor Logo | Entity | 協賛ロゴの表示情報と公開状態 |
| Business Profile | Aggregate Root | 認証Identityと業務上の本人・所有者の対応 |
| Entry Ticket Offering | Aggregate Root | Entry Ticket種別、価格、販売期間、販売数量、購入制限、販売停止 |
| Order | Aggregate Root | 外部決済前から追跡する購入取引とOrder Itemの整合性 |
| Order Item | Entity | Order内の購入対象と購入時条件の論理Snapshot |
| Entry Sales Allocation | Entity / Allocation | Entry Ticket販売数量の支払前確保 |
| Entry Ticket | Aggregate Root | 1枚ごとの入場権、状態、Owner |
| Karaoke Slot | Aggregate Root | 排他的Slotの販売可否、時間、Hold / Sold整合性 |
| Karaoke Hold | Entity | Slotの一時確保とその購入試行への帰属 |
| Karaoke Reservation | Aggregate Root | 支払確定済みSlot利用権 |
| Karaoke Ticket | Aggregate Root | Reservationの当日受付用一回権利 |
| Goods | Aggregate Root | 商品定義と販売条件 |
| Goods Inventory | Aggregate / logical boundary | 商品ごとの販売可能数量と割当整合性 |
| Goods Sales Allocation | Entity / Allocation | 支払前のGoods在庫確保 |
| Goods Order Item | Order Item subtype | 購入したGoods、数量、購入時条件 |
| Goods Handoff | Entity | 会場受け渡しの一回完了状態 |
| Entry Check-in | Immutable Event Entity | Entry Ticketの利用成立記録 |
| Karaoke Check-in | Immutable Event Entity | Karaoke Ticketの利用成立記録 |
| Notification Request | Aggregate Root | Business Transactionと分離した通知要求・送信状態 |
| Consistency Review Case | Domain support entity | 自動継続が安全でない外部/内部不整合を人手確認対象として追跡 |

`Consistency Review Case` は通常業務の成功状態ではない。外部決済の権威ある結果とBusiness Databaseの反映状態等に安全に自動解決できない不整合が生じた場合だけ作成する。Retry回数、Runbook、監視方法は `SPEC-150` / `SPEC-160` が定義する。

### 6.2 論理関係図

```mermaid
erDiagram
    AUTH_IDENTITY ||--|| BUSINESS_PROFILE : corresponds_to
    BUSINESS_PROFILE ||--o{ ORDER : places
    ORDER ||--|{ ORDER_ITEM : contains

    ENTRY_TICKET_OFFERING ||--o{ ORDER_ITEM : purchased_as
    ORDER_ITEM ||--o{ ENTRY_SALES_ALLOCATION : reserves
    ORDER_ITEM ||--o{ ENTRY_TICKET : issues
    BUSINESS_PROFILE ||--o{ ENTRY_TICKET : owns
    ENTRY_TICKET ||--o| ENTRY_CHECKIN : consumed_by

    KARAOKE_SLOT ||--o{ KARAOKE_HOLD : historical_holds
    ORDER_ITEM ||--o| KARAOKE_HOLD : secures
    BUSINESS_PROFILE ||--o{ KARAOKE_HOLD : holds
    KARAOKE_SLOT ||--o| KARAOKE_RESERVATION : reserved_as
    ORDER_ITEM ||--o| KARAOKE_RESERVATION : fulfills
    BUSINESS_PROFILE ||--o{ KARAOKE_RESERVATION : owns
    KARAOKE_RESERVATION ||--|| KARAOKE_TICKET : issues
    BUSINESS_PROFILE ||--o{ KARAOKE_TICKET : owns
    KARAOKE_TICKET ||--o| KARAOKE_CHECKIN : consumed_by

    GOODS ||--|| GOODS_INVENTORY : has
    GOODS ||--o{ GOODS_ORDER_ITEM : purchased_as
    ORDER ||--|{ GOODS_ORDER_ITEM : contains_subtype
    GOODS_ORDER_ITEM ||--o{ GOODS_SALES_ALLOCATION : reserves
    BUSINESS_PROFILE ||--o{ GOODS_ORDER_ITEM : purchases
    GOODS_ORDER_ITEM ||--|| GOODS_HANDOFF : fulfilled_by

    ORDER ||--o{ NOTIFICATION_REQUEST : causes
    KARAOKE_RESERVATION ||--o{ NOTIFICATION_REQUEST : causes
```

上図は論理Cardinalityを示し、DB tableやForeign Keyの物理設計を固定しない。

## 7. 共通Value Object / Configuration

### 7.1 Money

`Money` は以下のDomain意味を持つ。

- `amount`: 通貨の最小単位による0以上の整数
- `currency`: 当該金額の通貨を識別する値

浮動小数点を金額のCanonical表現として使用してはならない。

販売設定の価格、Order Item Snapshotの単価と小計、Orderの合計の `amount` は、通貨によらず、通貨の最小単位で99,999,999以下とする（金額の上限。`BR-SAL-011`）。

購入開始後のOrder / Order Itemは、購入開始時点でServer-sideから決定した価格と通貨のSnapshotを保持し、後から販売設定が変更されても既存Orderの金額を暗黙に書き換えない。

当該Eventに属する販売設定（§10のEntry Ticket Offering、Karaoke Sales Configuration、Goods）の価格の `currency` は1種類とする（`BR-SAL-009`）。どの通貨を使うかは販売設定の値であり、本書は特定の通貨に固定しない。

### 7.2 Quantity

購入数量・販売数量・在庫数量は0以上の整数で表す。購入要求数量は対象商品に対して1以上でなければならない。上限値は対象Domainの販売設定に従う。

### 7.3 Business Timezone

本システムの業務上の基準Timezoneは **`Asia/Tokyo`** とする。

- イベント開催日時、販売期間、Karaoke Slot、受付判断等の業務上の「何日」「何時」は `Asia/Tokyo` を基準に解釈する。
- 絶対時刻と日付だけの情報を混同しない。
- 保存形式やAPI wire formatは `SPEC-100` / `SPEC-110` が定義する。

### 7.4 Sales Period

`Sales Period` は `[starts_at, ends_at)` の半開区間とする。

- `starts_at` と同時刻から新規購入を許可できる。
- `ends_at` と同時刻以降は新規購入を許可しない。
- `ends_at` は `starts_at` より後でなければならない。
- 販売停止はSales Periodとは独立したControlであり、期間内でも新規購入を禁止できる。

### 7.5 Purchase Limit

`Purchase Limit` は対象販売単位ごとに、1 Business Profileが確定できる最大数量を定義する。

購入可否判定では、少なくとも次を合算対象とする。

- 当該Business Profileの確定済み購入数量。権利が後から取消済みになっても、Purchase Limit消費を明示的に回復させる正規のDomain operationが成立しない限り計数対象に残す
- 当該Business Profileが現在有効なSales AllocationまたはKaraoke Holdとして確保中の数量
- 同一Orderのretryによる重複要求は新しい権利として重複計数しない

取消・解放済みの一時確保は購入制限の消費量から除外する。Refundの存在だけで確定済み購入のPurchase Limit消費を自動回復させてはならない。回復させる場合は対象Domainの正規取消Ruleとして明示的に成立させる。

### 7.6 Sale Control State

販売対象の運用上の制御状態は次の2状態とする。

- `ENABLED`: Sales Period、数量、購入制限等の他条件を満たす場合に新規購入可能
- `SUSPENDED`: 新規購入を禁止する。既存Order・確定済み権利を暗黙に取消さない

公開表示用の「販売開始前」「販売中」「販売終了」「売り切れ」「購入制限到達」等は、Control State、Sales Period、在庫・容量、Actorごとの購入制限から導出する。画面上の文言は `SPEC-050` が定義する。

## 8. Event / Public Information Domain

### 8.1 Event

`Event` は本システムが扱うイベントの業務上のルート情報であり、少なくとも以下の論理情報を所有する。

- イベント名称
- 概要
- 開催日時または開催期間
- 会場名称
- 会場案内・アクセス情報
- 注意事項
- FAQ Item群
- Announcement群
- Sponsor Logo群（§8.4）

開催日時・会場等が未確定の場合、未確定値を推測して公開してはならない。公開可能な情報だけを公開状態へ遷移させる。

### 8.2 Publication State

FAQ Item、Announcement、Sponsor Logoその他公開/非公開を切り替える独立コンテンツは以下の状態を持つ。

- `DRAFT`: 運営編集対象だが一般公開しない
- `PUBLISHED`: Guestを含む利用者へ公開する
- `ARCHIVED`: 過去情報として通常公開対象から外す。履歴として保持してよい

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> PUBLISHED: 公開内容が確定した
    PUBLISHED --> DRAFT: 公開を一時解除して編集対象へ戻す
    PUBLISHED --> ARCHIVED: 通常公開を終了した
    DRAFT --> ARCHIVED: 未公開のまま廃止した
    ARCHIVED --> DRAFT: 再利用のため編集対象へ戻した
```

`ARCHIVED` から直接 `PUBLISHED` へ遷移させず、一度 `DRAFT` に戻して公開対象内容を確認する。

### 8.3 Event Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-EVT-001 | Eventの開催日時、会場、注意事項等は変更可能なDomain情報として保持し、外部事実が未設定の場合に推測値を生成してはならない。 | FR-PUB-001〜004, FR-PUB-011, FR-ADM-018, FR-XFN-022〜023 | - |
| BR-EVT-002 | Guestへ返すFAQ / Announcementは `PUBLISHED` のものだけとし、`DRAFT` / `ARCHIVED` を公開データとして扱ってはならない。 | FR-PUB-005〜006 | INV-010-08 |
| BR-EVT-003 | 公開情報の変更は既に成立したOrder、Ticket、Reservation、Goods購入の権利内容を暗黙に変更または取消してはならない。 | FR-XFN-023 | INV-010-01, INV-010-07 |
| BR-EVT-004 | 開催日時等の変更が既存権利へ影響する場合、通常の公開情報編集だけで権利状態を変更してはならず、対象Domainの明示的な変更Ruleを経由しなければならない。 | FR-ADM-020, FR-XFN-023 | INV-010-07 |
| BR-EVT-005 | Guestを含む利用者へ返すSponsor Logoは `PUBLISHED` のものだけとし、`DRAFT` / `ARCHIVED` を公開データとして扱ってはならない。表示順は運営が設定した順序に従う。 | FR-PUB-011, FR-PUB-015, FR-ADM-018 | INV-010-08 |
| BR-EVT-006 | Eventの名称（`name`）は1行とし、CR（U+000D）・LF（U+000A）を含んではならない。Eventの名称の変更（`SPEC-110` `API-ADM-CNT-002`）と初期データの投入（`SPEC-100` `DB-SEED-003`）は、反する値を除去・置換で補正せずに拒否する。名称はEmailの件名に入る（`SPEC-120` §10〜§14、`SPEC-140` `SEC-EML-006`）。CR・LF以外の文字、長さ、前後の空白の扱いは本Ruleで定めない（`UCR-030-008`）。 | FR-PUB-001, FR-ADM-018 | - |

### 8.4 Sponsor Logo

`Sponsor Logo` は少なくとも以下の論理情報を持つ。

- 表示名称（画像の代替テキストを兼ねる）
- 外部HTTPS画像URL（画像アップロードは提供しない）
- リンク先（任意。運営が設定した公開可能な外部URL）
- 表示順
- Publication State

画像そのものの制作・取得元は運営が用意する素材であり、本書は権利関係や画像形式を定義しない。Sponsor Logoの追加・変更・公開状態の変更は、コード変更を前提とせず運営が行える。

画像URLは環境設定で許可されたexact HTTPS originに限定する。任意リンクもHTTPSのみとし、安全なURLの検証は `SPEC-140`、許可originとCSPの配置は `SPEC-180` が所有する。APIは画像・リンク先を取得／proxyしない。公開順は `sort_order`、同値時はPublic Reference昇順とする。通常運用でhard deleteせずPublication Stateで公開を制御する。

## 9. User / Business Profile / Ownership Domain

### 9.1 Auth IdentityとBusiness Profile

Neon Auth Identityは認証IdentityのSystem of Recordであり、Business ProfileはBusiness Databaseに存在する業務上の本人Entityである。

Cardinalityは以下とする。

```text
Neon Auth Identity 1 ─── 1 Business Profile
```

認証済みIdentityが本システムの業務機能を利用する場合、対応するBusiness Profileが一意に存在しなければならない。同一Auth Identityに複数のBusiness Profileを対応させてはならず、1つのBusiness Profileを複数Auth Identityで共有してはならない。

Password CredentialやNeon Auth内部のCredential状態をBusiness Profileへ保存しない。

### 9.2 Business ProfileのOwner

Business ProfileのOwnerは対応するAuth Identity本人である。本人向けProfile参照・更新では、Requestで指定された任意のuser identifierではなく、Server-sideで検証したAuth Identityから対象Business Profileを解決する。

本人編集可能な項目は任意のDisplay nameとする。保存前にECMAScript `String.prototype.trim()` 相当で前後空白を除去し、空文字は未設定（NULL）へ正規化する。設定値はwell-formedなUnicode文字列（ECMAScript `String.prototype.isWellFormed()` 相当。対になっていないsurrogate code point、すなわちUnicode General Category `Cs` を含まない）に限り、1〜80 Unicode code pointsで、内部の制御文字（Unicode General Category `Cc`）を許可しない。well-formedでない値は、置換文字（U+FFFD）への置き換えや該当code pointの除去で補正して保存せず、拒否する。Neon Authの氏名とは独立し、メール・氏名等から推測して補完しない。未設定でも登録・購入を妨げず、画面では個人情報を使わない「未設定」を表示する。型・CHECKは `SPEC-100`、PATCHの省略／nullの意味は `SPEC-110` が所有する。

### 9.3 Customerの導出

`Customer` は永続Roleではない。Business Profileが次のいずれかの業務関係を持つ場合、その文脈でCustomerとみなす。

- Orderを購入者として所有する
- Entry Ticketを所有する
- Karaoke Reservation / Karaoke Ticketを所有する
- Goods Order Itemを購入者として所有する

Administrator / Staff権限はCustomer関係から導出してはならない。

### 9.4 Ownership Cardinality

| Domain Data | Owner / Customer | Cardinality | 所有権変更 |
|---|---|---|---|
| Business Profile | 対応Auth Identity | 1:1 | 通常操作では不可 |
| Order | 購入開始時のBusiness Profile | Profile 1 : Order 0..* | 不可 |
| Entry Ticket | 対応Orderの購入者 | Profile 1 : Ticket 0..* | 不可 |
| Karaoke Hold | 購入開始時のBusiness Profile | Profile 1 : Hold 0..* | 不可 |
| Karaoke Reservation | 対応Orderの購入者 | Profile 1 : Reservation 0..* | 不可 |
| Karaoke Ticket | ReservationのCustomer | Profile 1 : Ticket 0..* | 不可 |
| Goods Order Item | 対応Orderの購入者 | Profile 1 : Goods Order Item 0..* | 不可 |
| Check-in対象権利 | 対応TicketのOwner | Ticket側から一意に導出 | 不可 |

### 9.5 User / Ownership Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-USR-001 | 認証済み業務操作はServer-sideで検証したNeon Auth Identityから一意のBusiness Profileを解決しなければならない。 | FR-AUTH-009〜012, FR-XFN-002〜003 | INV-010-08 |
| BR-USR-002 | Customerは業務関係から導出し、独立した高権限Roleとして保存または認可根拠に使用してはならない。 | FR-AUTH-013 | INV-010-08 |
| BR-USR-003 | OrderのCustomerはOrder作成時に確定し、その後の通常操作で別Business Profileへ変更してはならない。 | FR-TKT-008, FR-MYP-002, FR-XFN-017 | INV-010-08 |
| BR-USR-004 | Entry Ticket、Karaoke Reservation、Karaoke Ticket、Goods Order ItemのOwner / Customerは、それらを成立させたOrderのCustomerと一致しなければならない。 | FR-TKT-019〜023, FR-KRK-018, FR-KRK-024〜025, FR-GDS-012〜013, FR-MYP-003〜010 | INV-010-08 |
| BR-USR-005 | 通常の利用者操作としてTicket、Reservation、Goods購入の譲渡・Owner変更を成立させてはならない。 | FR-MYP-002, FR-MYP-012 | INV-010-08 |
| BR-USR-006 | 利用者向け参照・更新では対象識別子を知っていることだけを権限根拠にせず、認証IdentityとOwner関係をServer-sideで検証しなければならない。 | FR-TKT-023, FR-MYP-002, FR-MYP-012, FR-XFN-003, FR-XFN-017 | INV-010-08 |
| BR-USR-007 | Administrator / Staffが業務権限により他者データへアクセスする場合も、Role Permission Matrixに基づくServer-side認可を必須とし、Owner RuleをUIだけで迂回してはならない。 | FR-ADM-001, FR-ADM-019〜020, FR-STF-001, FR-STF-016, FR-XFN-004, FR-XFN-025 | INV-010-08 |

Role Assignmentの種類とPermission Matrixは `SPEC-060`、Admin / Staff画面ごとの参照範囲は `SPEC-130` が定義する。

## 10. Sales Configuration Domain

### 10.1 Entry Ticket Offering

`Entry Ticket Offering` はEntry Ticketの販売種別を表し、少なくとも以下をDomain上保持する。

- 表示名称
- 価格 `Money`
- Sales Period
- Sale Control State
- 販売数量上限
- Purchase Limit
- 公開に必要な説明情報

販売数量上限は正規のTicket発行可能総数を制約する有限容量である。

### 10.2 Karaoke Sales Configuration

Karaokeの販売Configurationは少なくとも以下を保持する。

- 表示名称
- 価格 `Money`
- Sales Period
- Sale Control State
- Purchase Limit
- 標準利用時間
- 標準整備時間

標準サイクルは以下とする。

```text
利用時間: 15分
整備時間: 5分
1サイクル: 20分
```

標準値から異なるSlot構成を許可する必要がある場合でも、各Karaoke Slotは利用開始、利用終了、整備終了を明示的に持ち、排他的占有区間を一意に決定できなければならない。Slot生成・例外構成の詳細は `SPEC-090` が定義する。

### 10.3 Goods Sales Configuration

`Goods` は少なくとも以下を保持する。

- 商品名称
- 価格 `Money`
- Sales Period
- Sale Control State
- 公開情報
- Goods Inventoryへの1対1関係

Goodsの標準履行方式は会場受け取りとする。配送住所、配送業者、配送追跡を標準Domainへ追加しない。

### 10.4 Sales Availability

販売可否は単一の保存済みBooleanだけで決めず、次の条件をDomain Ruleとして評価した結果である。

```text
sale_available =
  Sale Control State == ENABLED
  AND now ∈ Sales Period
  AND required capacity / inventory / slot is available
  AND Purchase Limit is not exceeded
  AND actor is otherwise eligible
```

公開上の表示可否と、実際の購入成立可否は別である。Clientで「購入可能」と表示されていても、実行時にServer-sideで現在状態を再評価する。

### 10.5 Sales Configuration Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-SAL-001 | Entry Ticket / Karaoke / Goodsの決済金額は購入開始時にServer-sideの販売Configurationから決定し、Client入力価格を権威ある値として採用してはならない。 | FR-TKT-004, FR-KRK-014, FR-GDS-005, FR-XFN-016 | INV-010-09 |
| BR-SAL-002 | Order作成後に販売価格が変更されても、既存Orderの購入時価格Snapshotを暗黙に変更してはならない。 | FR-XFN-023 | INV-010-01, INV-010-09 |
| BR-SAL-003 | 新規購入はSales Periodの開始時刻を含み、終了時刻を含まない。 | FR-TKT-002, FR-KRK-007, FR-GDS-004 | - |
| BR-SAL-004 | `SUSPENDED` は新規購入だけを停止し、既存Order、既存Allocation、確定Ticket、Reservation、Goods購入を暗黙に取消さない。 | FR-PUB-010, FR-KRK-030, FR-ADM-012, FR-XFN-023 | INV-010-01, INV-010-07 |
| BR-SAL-005 | 購入開始時はClient表示後の状態変化を考慮し、販売期間、停止状態、数量、購入制限をServer-sideで再評価する。 | FR-TKT-005〜006, FR-KRK-009, FR-GDS-005〜006, FR-XFN-026 | INV-010-08, INV-010-09 |
| BR-SAL-006 | Purchase Limit判定では確定済み数量と同一Profileの有効な一時確保数量を合算し、並行Requestで上限を回避できないようにする。 | FR-TKT-026, FR-KRK-007, FR-GDS-004, FR-XFN-026 | INV-010-10 |
| BR-SAL-007 | retryによって同一Order / 同一Allocationを再評価する場合、同じ確保数量を新規確保として二重計数してはならない。 | FR-TKT-026, FR-XFN-012 | INV-010-10 |
| BR-SAL-008 | AdministratorがEntry販売数量上限またはGoods販売可能在庫を変更する場合、既存の有効確保数量 + 確定販売数量を下回る値へ通常更新してはならない。既存権利を暗黙に失効させる在庫・容量変更は禁止する。 | FR-ADM-014, FR-ADM-016, FR-ADM-020, FR-XFN-023 | INV-010-01, INV-010-07 |
| BR-SAL-009 | 当該Event（`SPEC-100` `DB-SEED-001` により高々1件）に属するEntry Ticket Offering、Karaoke Sales Configuration、Goodsの価格 `Money` の `currency` は、すべて同一でなければならない。販売設定の変更は、当該Eventの他の販売設定のいずれの `currency` とも一致しない `currency` への変更を拒否し（`SPEC-110` `API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004`）、初期データの投入は、既存の販売設定と異なる `currency` を持つ販売設定を作ってはならず、その要求を拒否する（`SPEC-100` `DB-SEED-003`）。これにより、`currency` が揃った状態から混在を作らず、混在した状態では既にある `currency` へ揃える変更だけを受け付ける。本Ruleに反して `currency` の異なる販売設定が存在する場合も、それらのItemを1つのOrderへ束ねてはならず、Orderを作らずに購入開始を失敗させる（`SPEC-070` `PAY-ORD-006`、`SPEC-110` `API-PUR-CART-001`）。 | FR-ADM-014〜016, FR-CRT-007 | INV-010-09 |
| BR-SAL-010 | Entry Ticket Offering、Karaoke Sales Configuration、Goodsの表示名称（`SPEC-100` の `name`）と、Order Item Snapshotの名称（`SPEC-100` §17 `item_name_snapshot`）は、次をすべて満たさなければならない。(1) ECMAScript `String.prototype.trim()` 相当で前後の空白を除いた値と等しく、空でない。(2) well-formedなUnicode文字列である（ECMAScript `String.prototype.isWellFormed()` 相当。対になっていないsurrogate code point、すなわちUnicode General Category `Cs` を含まない）。(3) 1〜200 Unicode code pointsである。(4) 制御文字（Unicode General Category `Cc`）を含まない。販売設定の変更と初期データの投入は、入力の名称をtrimしてから (2)〜(4) と空でないことを検証し、trim後の値を保存する。空の値（空白だけの値を含む）と (2)〜(4) に反する値は、切り詰め、置換文字（U+FFFD）への置き換え、該当code pointの除去で補正して保存せず、要求を拒否する（`SPEC-110` `API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004`、`SPEC-100` `DB-SEED-003`）。Order Item Snapshotの名称は作成後に変更せず（`BR-SAL-002`）、本Ruleに反する名称のSnapshotを作ってはならない。その場合はOrderを作らずに購入開始を失敗させる（`SPEC-110` §28）。決済Providerへ渡すline itemの名称はSnapshotの名称をそのまま使い、本Ruleを満たす名称を理由に決済の開始を拒否してはならない（`SPEC-070` §8）。 | FR-ADM-014〜016, FR-CRT-007 | - |
| BR-SAL-011 | Entry Ticket Offering、Karaoke Sales Configuration、Goodsの価格 `Money` の `amount`（`SPEC-100` の `unit_amount`）、Order Item Snapshotの単価（`SPEC-100` §17 `unit_amount`）と小計（`line_total_amount`。単価×数量）、Orderの合計（`SPEC-100` §16 `total_amount`）は、通貨によらず、通貨の最小単位で0以上99,999,999以下の整数でなければならない（以下「金額の上限」）。販売設定の変更と初期データの投入は、金額の上限を超える価格を切り詰めて補正せず、要求を拒否する（`SPEC-110` `API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004`、`SPEC-100` `DB-SEED-003`）。金額の上限を超える単価のSnapshotを作ってはならず、その場合はOrderを作らずに購入開始を失敗させる。各単価が金額の上限以内でも、作るOrderの合計が金額の上限を超える場合は、Orderを作らずに購入開始を拒否する。購入者は、数量の変更または明細の削除で合計を金額の上限以下にすれば購入を開始できる。金額を切り詰めず、Orderを複数に分けない（`SPEC-110` §28）。決済Providerへ渡す金額は本Ruleを満たすOrder Item SnapshotとOrderの合計であり、本Ruleを満たす金額を理由に決済の開始を拒否してはならない（`SPEC-070` §8）。 | FR-ADM-014〜016, FR-CRT-007, FR-XFN-016 | INV-010-09 |

## 11. Order / Order Item Domain

### 11.1 Orderの意味

`Order` は、一回の外部決済へ対応する購入取引の内部記録である。Entry Ticket、Karaoke、Goodsのいずれの購入でも、外部決済画面へ遷移する前に必ずBusiness Databaseへ永続化される。

Orderは少なくとも次の論理情報を保持する。

- Customer
- Order purpose
- Order Item群
- 購入時価格Snapshotと合計金額
- 現在のOrder State
- 作成時刻
- 外部決済との照合に必要な論理関連
- 必須権利・割当の成立を追跡できる関連

外部識別子の具体Fieldは `SPEC-070` / `SPEC-100` が定義する。

### 11.2 Order Purpose

Orderは次のいずれか1つのPurposeを持つ。

| Purpose | 含むOrder Item |
|---|---|
| `ENTRY_TICKET_PURCHASE` | Entry Ticket Order Itemだけ |
| `KARAOKE_PURCHASE` | 1つのKaraoke Order Item |
| `GOODS_PURCHASE` | Goods Order Itemだけ |
| `ENTRY_GOODS_PURCHASE` | Entry Ticket Order ItemとGoods Order Itemの両方 |

Purposeは、Order作成時にServer-sideが含まれるOrder Itemから決定し、作成後に変更しない。Clientが指定したPurposeを採用してはならない。

Karaokeを他のPurposeのOrder Itemと混在させるOrderは定義しない。理由は、Karaoke Holdが1つの排他的Slotを時間限定で支払前に確保し、その有効期限が支払期限と連動するため、Entry TicketやGoodsのAllocationと解放条件・失効条件が異なるからである。混在させるとKaraoke Holdの失効がEntry TicketとGoodsの確定まで阻害する。

Entry TicketとGoodsは、どちらも支払前にSales Allocationで確保し、確定・解放の条件が同形であるため、利用者が1回の支払操作で購入できるよう1つの複合Order（§11.9）にまとめてよい。同一Purpose内では複数Order Itemを持ってよい。ただしKaraoke Orderは1つの排他的Slot購入を1 Orderとして扱い、1つのOrderに複数Karaoke Slotを混在させない。

### 11.3 Order Item subtype

`Order Item` は以下のいずれかのDomain subtypeである。

- `Entry Ticket Order Item`: Entry Ticket Offeringと購入数量を参照する
- `Karaoke Order Item`: 1つのKaraoke SlotとKaraoke Holdを参照する
- `Goods Order Item`: 1つのGoodsと購入数量を参照する

Order Itemは購入開始時点の価格、対象、数量等を論理Snapshotとして保持し、販売Configurationの後変更で過去取引の内容が変わらないようにする。

### 11.4 Order State

OrderのCanonical Stateは以下とする。

| State | 意味 | Terminal |
|---|---|---|
| `PREPARED` | Business Databaseへ永続化済みで、購入条件・必要な一時確保が成立しているが、外部決済待機状態へまだ進んでいない | No |
| `AWAITING_PAYMENT` | 外部決済を開始でき、権威ある支払確定を待っている | No |
| `CONFIRMED` | 権威ある支払確定に基づき、Order確定と必須権利生成・割当確定が一貫して成立した | Yes for successful purchase lifecycle |
| `PAYMENT_FAILED` | 当該Orderの支払が成立しないことが権威ある結果として確定した | Yes |
| `CANCELED` | 支払確定前に購入試行が明示的に取消され、確保資源が解放された | Yes |
| `EXPIRED` | 支払確定前に購入試行の有効期限が終了し、確保資源が解放された | Yes |
| `REVIEW_REQUIRED` | 外部権威情報と内部状態の間に、自動継続が安全でない不整合が検出され、人手または専用Recoveryが必要 | No |

`CONFIRMED` は単に「支払情報を受信した」状態ではない。Entry Ticket購入なら必要枚数のTicket発行、Karaoke購入ならReservation・Slot Sold・Karaoke Ticket発行、Goods購入ならInventory Allocationの確定とGoods Order Itemの履行可能化までが成功Transactionとして成立して初めて `CONFIRMED` とする。

### 11.5 Order State Machine

```mermaid
stateDiagram-v2
    [*] --> PREPARED: Orderを外部決済前に永続化し必要な確保が成立
    PREPARED --> AWAITING_PAYMENT: 外部決済を開始可能になった
    PREPARED --> CANCELED: 購入開始を取消した
    PREPARED --> EXPIRED: 一時確保の有効性が失効した
    PREPARED --> REVIEW_REQUIRED: 安全に自動継続できない不整合を検出

    AWAITING_PAYMENT --> CONFIRMED: 権威ある支払確定 + 必須権利生成が一貫してCommit
    AWAITING_PAYMENT --> PAYMENT_FAILED: 支払不成立が権威ある結果として確定
    AWAITING_PAYMENT --> CANCELED: 支払確定前の取消が成立
    AWAITING_PAYMENT --> EXPIRED: 支払確定前に有効期限が終了
    AWAITING_PAYMENT --> REVIEW_REQUIRED: 外部結果と内部反映を安全に自動解決できない

    REVIEW_REQUIRED --> CONFIRMED: 権威ある支払と必要権利を安全に再照合し一貫して確定
    REVIEW_REQUIRED --> PAYMENT_FAILED: 支払不成立を安全に確定
    REVIEW_REQUIRED --> CANCELED: 未支払であることを確認し取消
```

### 11.6 Checkout開始失敗とWebhook反映待ち

- 外部Checkoutの開始に失敗しても、Orderを削除しない。
- Checkoutがまだ成立していない場合、Orderは `PREPARED` に留まり、安全に再試行可能である。
- Checkout開始後、支払確定のDomain反映を待つ間は `AWAITING_PAYMENT` とする。
- Browserが外部決済の成功画面から戻っただけでは `CONFIRMED` へ遷移しない。
- 外部では支払成功が確認できるが内部確定処理を安全に適用できない場合、通常成功として扱わず `REVIEW_REQUIRED` を用いることができる。

外部Event別の状態観測、Checkout期限、Webhook retryは `SPEC-070`、Recovery policyは `SPEC-150` が定義する。

### 11.7 Order Business Rules

| Rule ID | Precondition / Rule / Result | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-ORD-001 | 購入者が認証済みで販売Ruleを満たす場合、外部決済遷移前にOrderを `PREPARED` として永続化しなければならない。永続化失敗時は外部決済へ進めない。 | FR-TKT-007〜010, FR-KRK-013, FR-GDS-007, FR-XFN-009, FR-XFN-027 | INV-010-01 |
| BR-ORD-002 | OrderのCustomerはServer-sideで解決したBusiness Profileとし、Client指定Ownerを採用してはならない。 | FR-TKT-008, FR-XFN-003, FR-XFN-017 | INV-010-08 |
| BR-ORD-003 | Orderの金額はOrder ItemのServer-side価格Snapshotから計算し、Clientのprice / totalを権威値にしてはならない。 | FR-TKT-004, FR-KRK-014, FR-GDS-005, FR-XFN-016 | INV-010-09 |
| BR-ORD-004 | `PREPARED` / `AWAITING_PAYMENT` のOrderだけが未確定購入として扱われ、Ticket / Reservation / Goods履行権を有効に提供してはならない。 | FR-TKT-017〜018, FR-KRK-027, FR-XFN-028〜029 | INV-010-07 |
| BR-ORD-005 | Orderを `CONFIRMED` へ遷移させるDomain Triggerは「権威ある外部決済結果により支払が確定し、必須Domain更新を一貫してCommitできること」である。Browser redirectをTriggerにしてはならない。 | FR-TKT-011〜012, FR-KRK-017, FR-GDS-009, FR-XFN-010〜011 | INV-010-02, INV-010-07 |
| BR-ORD-006 | `CONFIRMED` 遷移は冪等であり、同一Orderに同じ支払確定が再入力されても2回目以降は既存の確定結果・既存権利を再利用し、新しい権利を生成してはならない。 | FR-TKT-013, FR-KRK-020, FR-GDS-010, FR-XFN-012〜013 | INV-010-02, INV-010-03, INV-010-10 |
| BR-ORD-007 | Order確定と必須権利生成の一部だけを成功としてCommitしてはならない。必須更新の一つでも成立しない場合、Orderを `CONFIRMED` として見せない。 | FR-TKT-016, FR-KRK-018〜023, FR-XFN-021 | INV-010-07 |
| BR-ORD-008 | `CONFIRMED`、`PAYMENT_FAILED`、`CANCELED`、`EXPIRED` から `PREPARED` / `AWAITING_PAYMENT` へ戻す通常遷移は禁止する。新しい購入試行は新しいOrderとして作成する。 | FR-XFN-012, FR-XFN-027〜028 | INV-010-02, INV-010-10 |
| BR-ORD-009 | 支払前に `CANCELED` / `EXPIRED` / `PAYMENT_FAILED` へ遷移するとき、そのOrderに属するEntry / Goods AllocationおよびKaraoke HoldはDomain Ruleに従い解放しなければならない。 | FR-KRK-016, FR-GDS-017, FR-XFN-027〜028 | INV-010-04, INV-010-07 |
| BR-ORD-010 | 外部支払結果と内部状態を安全に自動解決できない場合、既存確定データを削除せず `REVIEW_REQUIRED` または対応するConsistency Review Caseとして追跡可能にする。 | FR-ADM-021, FR-XFN-020〜021, FR-XFN-032 | INV-010-01, INV-010-07, INV-010-10 |
| BR-ORD-011 | `CONFIRMED` OrderのOrder Item内容、Customer、購入数量、購入時金額を販売設定変更で遡及的に変更してはならない。 | FR-MYP-007〜010, FR-ADM-002〜006, FR-XFN-023 | INV-010-01 |
| BR-ORD-012 | Order Purposeは作成後不変であり、Karaoke Orderは1 Orderにつき1排他的Karaoke Slotだけを対象とし、他のPurposeのOrder Itemを含まない。 | FR-KRK-004, FR-KRK-013〜019 | INV-010-04, INV-010-07 |

### 11.8 Orderの禁止遷移

明示された許可遷移以外はすべて禁止する。特に以下を禁止する。

- `PREPARED -> CONFIRMED` を、権威ある支払確定と必須権利生成なしで直接成立させる
- `CONFIRMED -> AWAITING_PAYMENT`
- `CONFIRMED -> PAYMENT_FAILED`
- `PAYMENT_FAILED -> CONFIRMED` を同一Orderの通常処理で行う
- `CANCELED -> CONFIRMED`
- `EXPIRED -> CONFIRMED`
- `CONFIRMED` を再確定して新規Ticket / Reservation / Inventory消費を追加する

返金・取消後の業務権利状態はOrder自体を支払前状態へ巻き戻さず、対象Ticket / Reservation / Goods Order Item側の取消状態として表現する。金融上のRefund lifecycleは `SPEC-070` がCanonical Ownerである。

### 11.9 Entry TicketとGoodsの複合Order

Cartを経由した購入開始では、Entry TicketとGoodsを1つのOrderにまとめられる。複合Orderでも、Entry TicketとGoodsそれぞれの販売Rule、Allocation、権利生成のRuleは各Domainの既存Ruleに従う。本節は、複合であることによって追加される整合Ruleだけを定める。

| Rule ID | Precondition / Rule / Result | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-ORD-013 | Order PurposeはOrder作成時にServer-sideがOrder Itemから決定する。Entry Ticketだけなら `ENTRY_TICKET_PURCHASE`、Goodsだけなら `GOODS_PURCHASE`、両方を含むなら `ENTRY_GOODS_PURCHASE` とする。Karaoke Order Itemを含むOrderを複合Orderにしてはならない。 | FR-CRT-002, FR-CRT-008 | INV-010-09 |
| BR-ORD-014 | Cartからの購入開始では、含まれる全Entry Ticket Allocation、全Goods Sales Allocationの確保が成立した場合だけOrderを `PREPARED` として永続化する。1つでも確保できない場合はOrderを作成せず、確保途中の `HELD` Allocationを残してはならない。 | FR-CRT-007, FR-CRT-008, FR-XFN-026 | INV-010-01, INV-010-07 |
| BR-ORD-015 | 複合OrderのBusiness Confirmationでは、全Entry Ticket Allocationの `COMMITTED` 化とEntry Ticket発行、全Goods Sales Allocationの `COMMITTED` 化とGoods Order Itemの `FULFILLABLE` 化、Order `CONFIRMED` を一貫して成立させなければならない。一部のItemだけの確定を通常結果にしてはならない。 | FR-CRT-009 | INV-010-02, INV-010-07 |
| BR-ORD-016 | 複合Orderが支払前に `CANCELED` / `EXPIRED` / `PAYMENT_FAILED` になる場合、当該Orderに属する全ての `HELD` AllocationをDomain Ruleに従って解放しなければならない（BR-ORD-009）。一部のItemだけを解放して他を `HELD` のまま残してはならない。 | FR-CRT-010, FR-XFN-027〜028 | INV-010-07, INV-010-10 |
| BR-ORD-017 | 複合Orderに含まれるEntry Ticket OfferingとGoodsの販売期間、Sale Control State、容量または在庫、Purchase Limitは、それぞれ従来のRule（BR-SAL-*、BR-GDS-*、BR-TKT-*）で判定する。複合であることを理由に判定を緩和してはならない。 | FR-CRT-007, FR-TKT-026 | INV-010-09, INV-010-10 |
| BR-ORD-018 | Order金額は、複合Orderでも各Order ItemのServer-side価格Snapshotの合計とし、Clientが保持するCart内の金額を権威値にしてはならない（BR-ORD-003）。 | FR-CRT-003, FR-CRT-005, FR-CRT-007 | INV-010-09 |
| BR-ORD-019 | Karaoke Orderと、Cartから作成するOrderは独立した別Orderであり、状態・支払・失効・Recoveryを共有しない。一方のOrderの失敗が他方の確保や権利を暗黙に変更してはならない。 | FR-CRT-002 | INV-010-04, INV-010-07 |
| BR-ORD-020 | Cartは参照と数量だけを保持するBrowser側の購入前補助である。Cartへの追加・変更・削除は、Order、Allocation、Hold、Inventoryを変更せず、他の利用者の購入可否にも影響してはならない。購入開始成功後は、当該Orderに含めたItemをCartから除去してよい。 | FR-CRT-001, FR-CRT-004, FR-CRT-011 | INV-010-01, INV-010-09 |
| BR-ORD-021 | 1つのOrderのOrder Itemの販売対象（Entry Ticket Offering、Goods、Karaoke Slot）は、すべて同じEventに属さなければならない。Cartからの購入開始は、異なるEventに属するItemを含む場合、Orderを作らずに拒否する（`SPEC-110` `API-PUR-CART-001`）。Eventごとに別のOrderへ分けない。Orderの確定の通知は、Order 1件につき1つのEventの名称を持つ（`SPEC-120` §17.1）。 | FR-CRT-007, FR-CRT-008 | - |

## 12. Entry Ticket Domain

### 12.1 Entry Sales Allocation

販売数量上限があるEntry Ticket Offeringでは、支払確定時点だけで容量を消費すると、複数Customerが同じ残数を前提に同時Checkoutへ進み、外部支払成功後に権利を発行できない状態が発生し得る。

これを防ぐため、有限容量のEntry Ticket購入では、Orderを `PREPARED` とする時点で購入数量に対応する `Entry Sales Allocation` を確保する。

AllocationのCanonical Stateは以下とする。

- `HELD`: 当該Orderのために一時確保中。新規販売可能数から差し引く
- `COMMITTED`: Order `CONFIRMED` により正規販売として確定。対応Entry Ticket発行済み
- `RELEASED`: 支払前取消・失効・失敗等により再販売可能数へ戻した

```mermaid
stateDiagram-v2
    [*] --> HELD: 販売Ruleを満たし数量を排他的確保
    HELD --> COMMITTED: Order確定とTicket発行が同一成功処理で成立
    HELD --> RELEASED: 支払前取消・失効・失敗
```

`COMMITTED` / `RELEASED` はTerminalであり、同じAllocationを再度 `HELD` に戻さない。

Entry Ticket Offeringの購入可能数量はDomain上、少なくとも以下を満たす。

```text
active_held_quantity + committed_quantity <= sales_capacity
```

### 12.2 Entry Ticketの発行単位

Entry Ticketは1名分の入場権を表す。

購入数量 `N` の `Entry Ticket Order Item` が `CONFIRMED` になった場合、正規に `N` 個のEntry Ticketを生成する。

各Ticketは、元Order Item内の購入数量単位に対して一意に対応しなければならない。例えば数量3の明細であれば、3つの異なる正規発行単位が存在する。Webhook再送等により同じ発行単位から2枚目のTicketを作成することは禁止する。

### 12.3 Entry Ticket State

| State | 意味 | Terminal |
|---|---|---|
| `VALID` | 正規発行済みで、現在Check-inに利用可能な権利 | No |
| `USED` | Entry Check-inが一度成立し、再利用不可 | Yes |
| `CANCELED` | 明示的な取消により利用権を失った | Yes |
| `EXPIRED` | 入場可能期間の終了等、Domain上の有効期間終了により利用不可 | Yes |

初期Stateは `VALID` とする。支払未確定の段階ではEntry Ticket Entity自体を有効権利として発行しない。

```mermaid
stateDiagram-v2
    [*] --> VALID: Confirmed Orderの正規発行単位から発行
    VALID --> USED: Entry Check-inが一度成立
    VALID --> CANCELED: 正規の取消Ruleが成立
    VALID --> EXPIRED: 入場権の有効期間が終了
```

`USED`、`CANCELED`、`EXPIRED` から `VALID` へ戻す通常遷移は禁止する。例外的な権利復旧Capabilityを将来導入する場合は `SPEC-080` / `SPEC-130` で明示的な認可と監査を定義し、本書の二重利用Invariantを破ってはならない。

### 12.4 Entry Ticket Business Rules

| Rule ID | Precondition / Rule / Result | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-TKT-001 | Entry Ticket新規購入ではOfferingが `ENABLED`、Sales Period内、必要数量が確保可能、Purchase Limit内でなければならない。 | FR-TKT-001〜006, FR-PUB-007, FR-PUB-010 | INV-010-09 |
| BR-TKT-002 | 有限販売数量のOfferingではOrder `PREPARED` と同時に必要数量を `HELD` Allocationとして確保し、確保できない場合は購入を開始してはならない。 | FR-TKT-005〜007, FR-TKT-025 | INV-010-01, INV-010-07, INV-010-10 |
| BR-TKT-003 | 全 `HELD` + `COMMITTED` 数量はOfferingのsales capacityを超えてはならない。並行購入・retryでも同じである。 | FR-TKT-025, FR-XFN-026 | INV-010-10 |
| BR-TKT-004 | 同一Business Profileの確定済みTicket数と有効Allocation数量の合計はPurchase Limitを超えてはならない。 | FR-TKT-026 | INV-010-10 |
| BR-TKT-005 | Order `CONFIRMED` 時、Allocationを `COMMITTED` にし、Order Item quantityと同数のEntry Ticketを同じ一貫した業務更新として発行する。 | FR-TKT-014〜016 | INV-010-03, INV-010-07 |
| BR-TKT-006 | 各Entry Ticketは `(Order Item, 正規購入数量単位)` に対して最大1つだけ存在し、retryによる重複発行を禁止する。 | FR-TKT-015, FR-XFN-013 | INV-010-03, INV-010-10 |
| BR-TKT-007 | `CONFIRMED` 前のOrderから有効Entry Ticketを作成・表示してはならない。 | FR-TKT-017〜018, FR-XFN-028〜029 | INV-010-07 |
| BR-TKT-008 | Entry TicketのOwnerは対応Order Customerと一致し、通常操作で変更してはならない。 | FR-TKT-019〜023, FR-MYP-003〜004 | INV-010-08 |
| BR-TKT-009 | `VALID` Ticketだけが通常のEntry Check-in対象であり、`USED` / `CANCELED` / `EXPIRED` は受付不能である。 | FR-STF-003〜007, FR-XFN-030〜031 | INV-010-05 |
| BR-TKT-010 | Entry Ticket取消はTicket stateを `CANCELED` にする明示的なDomain操作であり、Orderを支払前状態へ巻き戻さない。 | FR-TKT-024 | INV-010-01, INV-010-05 |
| BR-TKT-011 | Entry Ticket取消後に販売容量を回復させる場合、取消が権利回復可能な販売枠を実際に返還することを対象Cancellation policyが認める場合だけ行う。Refund単独を自動的な容量回復根拠にしてはならない。 | FR-TKT-024, FR-ADM-020 | INV-010-07 |

取消・返金条件の業務入口、RefundとのMappingは `SPEC-070`、Ticket lifecycleの詳細な受付有効期間・QRは `SPEC-080` が定義する。

## 13. Karaoke Slot / Hold Domain

### 13.1 Karaoke Slotの時間モデル

各Karaoke Slotは少なくとも以下の3時刻を論理的に持つ。

- `usage_start`: Customerが利用を開始する時刻
- `usage_end`: Customerの利用時間が終了する時刻
- `cycle_end`: 整備時間が終了し、当該Slotの占有が終了する時刻

必ず以下を満たす。

```text
usage_start < usage_end <= cycle_end
```

標準Slotは以下である。

```text
usage_end - usage_start = 15分
cycle_end - usage_end = 5分
```

販売・利用上の排他的占有区間は `[usage_start, cycle_end)` とする。Customerに表示する予約利用時間は `[usage_start, usage_end)` とする。

### 13.2 Slot重複

同一排他リソースに属する2つのKaraoke Slotは、販売可能または販売済みとして扱う場合、その排他的占有区間が重複してはならない。

排他リソースの具体的な識別単位（部屋、機材単位等）は `SPEC-090` が定義するが、Slotごとに排他Scopeを判定できなければならない。

### 13.3 Karaoke Slot State

| State | 意味 | Terminal |
|---|---|---|
| `AVAILABLE` | 新規Holdの対象になり得る未販売Slot | No |
| `HELD` | 1つの有効なKaraoke Holdに排他的に確保され、他Customerへ販売不可 | No |
| `SOLD` | 1つの確定Karaoke Reservationへ販売済み | Yes for normal sale lifecycle |
| `SALES_STOPPED` | 未販売だがAdministrator等により新規販売を停止 | No |

```mermaid
stateDiagram-v2
    [*] --> AVAILABLE: Slot生成
    AVAILABLE --> HELD: 1 CustomerのHoldが排他的に成立
    HELD --> AVAILABLE: Holdが解放または期限切れ
    HELD --> SOLD: 支払確定とReservation確定が一貫して成立
    AVAILABLE --> SALES_STOPPED: 新規販売を停止
    SALES_STOPPED --> AVAILABLE: 販売を再開
```

通常操作では `SOLD -> AVAILABLE`、`SOLD -> SALES_STOPPED` を行わない。確定Reservationを取消して再販売する業務が将来必要な場合は、Reservation取消とSlot再販売可否を一体の明示的Domain operationとして定義しなければならない。

### 13.4 Karaoke Hold

`Karaoke Hold` はReservationではない。支払確定前にSlotの排他性を守る一時確保である。

Holdは以下と一意に関連する。

- 1 Business Profile
- 1 Karaoke Slot
- 1 Karaoke Order / Karaoke Order Item

Hold Stateは以下とする。

- `ACTIVE`: 現在有効で、Slotを排他的に確保している
- `COMMITTED`: Order確定によりReservationへ変換済み
- `RELEASED`: 明示的取消・支払失敗等で解放済み
- `EXPIRED`: hold期限経過により解放済み

```mermaid
stateDiagram-v2
    [*] --> ACTIVE: Slot AVAILABLEから排他的確保
    ACTIVE --> COMMITTED: Order確定 + Reservation成立
    ACTIVE --> RELEASED: 購入取消・支払失敗等
    ACTIVE --> EXPIRED: Hold期限が終了
```

`ACTIVE` 以外のHoldはSlotの販売を妨げない。ただし `COMMITTED` Holdに対応するSlotは `SOLD` であるため再販売不可である。

Holdの具体秒数、期限計算、Checkout期限との具体同期方法は `SPEC-090` / `SPEC-070` が定義する。

### 13.5 Karaoke Slot編集Rule

AdministratorがSlotを編集する場合、既存の権利を暗黙に不整合へしてはならない。

- `AVAILABLE` / `SALES_STOPPED`: 時間・販売属性等、`SPEC-090` / `SPEC-130` で変更可能と定義された属性を変更してよい。ただし変更後も他Slotと排他的占有区間が重複してはならない。
- `HELD`: Holdの購入条件を変える時間・価格・排他Scope等の権利影響属性は通常編集してはならない。販売停止要求がある場合も、現在のHoldを黙って奪わない。
- `SOLD`: Reservationの利用時刻、排他Scope、Customer等、確定権利の意味を変える属性を通常のSlot編集で変更してはならない。表示補助等、権利意味を変えない属性だけを変更可能とする。

確定Reservationの変更・取消が必要な場合は、Slot編集ではなく明示的なReservation operationとして扱う。

### 13.6 Karaoke Slot / Hold Business Rules

| Rule ID | Precondition / Rule / Result | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-KRK-001 | 標準Karaoke Slotは利用15分 + 整備5分の20分サイクルを表現できなければならない。 | FR-KRK-005〜006 | - |
| BR-KRK-002 | Slotの排他的占有区間は `[usage_start, cycle_end)` とし、同一排他Scopeで販売可能なSlot同士を重複させてはならない。 | FR-KRK-002〜006, FR-KRK-028 | INV-010-04 |
| BR-KRK-003 | Karaoke購入開始時、Slotが `AVAILABLE`、販売期間内、販売停止でなく、Purchase Limit内であることをServer-sideで再評価する。 | FR-KRK-007〜010, FR-XFN-026 | INV-010-04, INV-010-08 |
| BR-KRK-004 | 同一Slotについて同時に成立可能な `ACTIVE` Holdは最大1つとする。競合要求は最大1件だけ成功する。 | FR-KRK-010〜012 | INV-010-04, INV-010-10 |
| BR-KRK-005 | Slotが `HELD` の間は、Hold Owner以外を含む新規購入者へ販売可能として扱ってはならない。 | FR-KRK-011〜012 | INV-010-04 |
| BR-KRK-006 | `ACTIVE` Holdが `RELEASED` / `EXPIRED` になった場合、他の禁止条件がなければSlotを `AVAILABLE` へ戻して再販売可能にする。 | FR-KRK-016 | INV-010-04 |
| BR-KRK-007 | Holdの具体期限が終了した後、そのHoldを根拠に新しいCheckout（新しいCheckout Attempt・Stripe Session）を作成・提示してはならない。期限の前に作成済みの既存のCheckout Sessionで、Stripeが当該Sessionの `expires_at` までに受け付けて完了した支払（期限内の支払。Stripe上の当該Sessionが支払済みで完了した支払。`SPEC-070` `PAY-CHK-007`）は、Stripeが支払を受け付けた時刻がHoldの期限の前か後かを問わず、確定の時点でHold / Slotが当該取引に保持されていれば支払確定に使える（`SPEC-090` §10.4。Holdの期限とStripeの時刻は比べない）。それ以外の期限後の外部支払結果は `SPEC-070` / `SPEC-090` のRecovery Ruleで安全に扱う（`UCR-030-004`）。 | FR-KRK-016, FR-XFN-021 | INV-010-04, INV-010-07 |
| BR-KRK-008 | Slot `HELD -> SOLD` は、同じHoldに結び付くOrderの権威ある支払確定、Reservation生成、Karaoke Ticket生成と一貫して成立しなければならない。 | FR-KRK-017〜023 | INV-010-03, INV-010-04, INV-010-07 |
| BR-KRK-009 | 同一排他的Slotに `SOLD` として成立可能なKaraoke Reservationは最大1件である。 | FR-KRK-019〜021 | INV-010-04 |
| BR-KRK-010 | Purchase Limit判定では確定Reservationと同一Profileの `ACTIVE` Holdを合算し、並行購入による制限回避を許さない。 | FR-KRK-007, FR-KRK-009〜012 | INV-010-10 |
| BR-KRK-011 | `SOLD` Slotの権利影響属性を通常編集して既存Reservationの日時・排他性を変更してはならない。 | FR-KRK-029〜030, FR-ADM-011〜012, FR-ADM-020 | INV-010-04, INV-010-07 |
| BR-KRK-012 | `SALES_STOPPED` は新規Holdを禁止するが、既存Reservationを取消さない。 | FR-KRK-030, FR-ADM-012 | INV-010-04, INV-010-07 |

## 14. Karaoke Reservation Domain

### 14.1 Reservationの意味とCardinality

Karaoke Reservationは、Customerが特定Karaoke Slotを利用する確定済み権利である。

Cardinalityは以下とする。

```text
Karaoke Order Item 1 ─── 0..1 Karaoke Reservation
Karaoke Slot       1 ─── 0..1 Karaoke Reservation
Business Profile   1 ─── 0..* Karaoke Reservation
```

支払未確定時にはReservationを確定権利として作成しない。支払前の排他確保はKaraoke Holdが表す。

### 14.2 Reservation State

Reservation Stateは以下とする。

- `CONFIRMED`: 支払確定済みで、対象Slotの利用権が有効
- `CANCELED`: 明示的な取消によりReservation権利を失った

Reservationの「利用済み」はKaraoke Ticket / Karaoke Check-inから導出し、Reservation自身へ重複した `USED` stateを持たせない。これによりTicket StateとReservation Stateの二重管理を避ける。

```mermaid
stateDiagram-v2
    [*] --> CONFIRMED: Order確定と同時に成立
    CONFIRMED --> CANCELED: 正規のReservation取消が成立
```

### 14.3 Reservation日時

Reservationの利用日時は対応Slotの確定時点の `usage_start` / `usage_end` を基準とする。Slotが `SOLD` になった後、通常のSlot編集でこれらを変更しないため、Reservation日時は安定して参照できる。

必要に応じて購入時の時間Snapshotを保持する物理方式は `SPEC-100` が定義する。

### 14.4 Reservation Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-KRK-013 | Reservationは支払確定済みOrderからのみ作成し、支払前HoldをReservationとして表示してはならない。 | FR-KRK-018, FR-KRK-024, FR-KRK-027 | INV-010-07 |
| BR-KRK-014 | 同一Karaoke Order Itemから作成可能なReservationは最大1件とし、retryで重複生成しない。 | FR-KRK-020 | INV-010-02, INV-010-10 |
| BR-KRK-015 | Reservation CustomerはOrder Customerと一致し、Slotは対応HoldのSlotと一致しなければならない。 | FR-KRK-018〜021, FR-KRK-024 | INV-010-04, INV-010-08 |
| BR-KRK-016 | 1つの排他的Slotに `CONFIRMED` Reservationを複数成立させてはならない。 | FR-KRK-021 | INV-010-04 |
| BR-KRK-017 | Reservation取消は対応Karaoke Ticketを利用不可へ遷移させなければならず、Ticketが既に `USED` の場合は通常取消として扱わない。 | FR-KRK-024〜026, FR-STF-009〜013 | INV-010-05, INV-010-07 |
| BR-KRK-018 | ReservationのCustomer / Slot / 利用時刻を通常の所有権移転やSlot編集で差し替えてはならない。 | FR-KRK-029, FR-ADM-011〜013 | INV-010-04, INV-010-08 |

RefundがReservation取消へ結び付く条件、取消後Slotを再販売するかどうかは `SPEC-070` / `SPEC-090` が詳細化する。ただし再販売する場合も、元Reservationを履歴から削除してはならない。

## 15. Karaoke Ticket Domain

### 15.1 Cardinality

```text
Karaoke Reservation 1 ─── 1 Karaoke Ticket
```

`CONFIRMED` Reservationには正規のKaraoke Ticketが必ず1つ存在しなければならない。同一Reservationから2つ以上のKaraoke Ticketを発行してはならない。

### 15.2 Karaoke Ticket State

| State | 意味 | Terminal |
|---|---|---|
| `VALID` | Reservationに対応する有効な受付権 | No |
| `USED` | Karaoke Check-inが一度成立済み | Yes |
| `CANCELED` | Reservation取消等により無効 | Yes |
| `EXPIRED` | 受付可能期間が終了し未使用のまま無効 | Yes |

```mermaid
stateDiagram-v2
    [*] --> VALID: Confirmed Reservationから1件発行
    VALID --> USED: Karaoke Check-in成立
    VALID --> CANCELED: Reservation取消等
    VALID --> EXPIRED: 受付可能期間終了
```

受付可能期間の具体的な前後許容時間は `SPEC-080` / `SPEC-090` が定義する。

### 15.3 Karaoke Ticket Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-KRK-019 | `CONFIRMED` Reservationの成立時にKaraoke Ticketを1件発行し、Order確定と同じ一貫したBusiness Transactionに含める。 | FR-KRK-022〜023 | INV-010-03, INV-010-07 |
| BR-KRK-020 | 同一Reservationに対応するKaraoke Ticketは常に最大1件であり、retry / 外部再送で重複発行しない。 | FR-KRK-023, FR-XFN-013 | INV-010-03, INV-010-10 |
| BR-KRK-021 | Karaoke Ticket OwnerはReservation Customerと一致し、通常操作で変更しない。 | FR-KRK-024〜025, FR-MYP-005〜006 | INV-010-08 |
| BR-KRK-022 | Entry TicketとKaraoke Ticketは異なるDomain Typeであり、一方を他方のCheck-inへ使用できない。 | FR-KRK-026, FR-STF-014, FR-XFN-018 | INV-010-05 |
| BR-KRK-023 | Karaoke Ticketが `VALID` であり、Reservationが `CONFIRMED` であり、Domain上の受付時間条件を満たす場合だけ通常Check-in可能とする。 | FR-STF-009〜013, FR-STF-015 | INV-010-05 |
| BR-KRK-024 | Reservationが `CANCELED` になった場合、未使用Karaoke Ticketを `CANCELED` にし、受付可能として残してはならない。 | FR-KRK-024〜026, FR-STF-011 | INV-010-05, INV-010-07 |

## 16. Goods / Inventory Domain

### 16.1 Goods Inventory

`Goods Inventory` はGoodsごとの販売可能数量と、支払前確保・確定販売の整合性を管理するDomain概念である。

Domain上、少なくとも以下の数量を区別する。

- `saleable_capacity`: 運営が販売可能として設定した総数量
- `held_quantity`: 有効なGoods Sales Allocationとして支払前に確保中の数量
- `committed_quantity`: 支払確定済みとして販売済みの数量

常に以下を満たさなければならない。

```text
held_quantity >= 0
committed_quantity >= 0
held_quantity + committed_quantity <= saleable_capacity
```

### 16.2 Goods Sales Allocation

Goods購入では、Order `PREPARED` の成立時に必要数量を支払前Allocationとして確保する。

Stateは以下とする。

- `HELD`: 支払前確保中
- `COMMITTED`: 支払確定済み販売へ変換済み
- `RELEASED`: 支払前取消・失効・失敗等により在庫へ戻した

```mermaid
stateDiagram-v2
    [*] --> HELD: 在庫を排他的確保
    HELD --> COMMITTED: Order確定
    HELD --> RELEASED: 支払前取消・失効・失敗
```

### 16.3 Goods Order Item State

Goods Order Itemは購入履歴上の明細であると同時に、会場受け渡し対象となる業務権利を持つ。

Stateは以下とする。

- `PENDING_PAYMENT`: Order未確定。受け渡し不可
- `FULFILLABLE`: Order確定済みで、会場受け渡し可能
- `CANCELED`: 正規の取消により受け渡し不可

`PENDING_PAYMENT -> FULFILLABLE` はOrder `CONFIRMED` と同時に成立する。

`PENDING_PAYMENT -> CANCELED` は、Orderが支払確定なしに `CANCELED` / `EXPIRED` / `PAYMENT_FAILED` になる遷移（`REVIEW_REQUIRED` からの遷移を含む）と同時に、当該Orderの `PENDING_PAYMENT` の全Itemについて成立する（Goods単独・複合とも。`BR-GDS-006`、`UCR-030-003`）。

`FULFILLABLE -> CANCELED` は、対象Goodsが未受け渡しであり、下流仕様で定義される正規の取消条件を満たす場合だけ許可する。

### 16.4 在庫復元

- `HELD` Allocationが支払前に `RELEASED` になる場合、数量は販売可能在庫へ戻る。
- 支払前のOrder終端でGoods Order Itemを `PENDING_PAYMENT -> CANCELED` にする場合（§16.3）、在庫は上記の `HELD` の解放で戻し、確定販売数量（committed）は変えない。このItemにはHandoffが作られていない（Handoffは確定時に作る）ので、Handoffを作らず、`VOID` も作らない。
- `COMMITTED` AllocationはRefundの存在だけで自動的に在庫へ戻さない。
- 確定済みGoods Order Itemが正規に `CANCELED` され、かつHandoffが未完了である場合、取消Ruleが在庫復元対象と定義するなら確定販売数量を減らし再販売可能在庫へ戻してよい。
- Handoff `COMPLETED` 後は通常の自動在庫復元を禁止する。返品等を将来導入する場合は別の明示的Domain Ruleが必要である。

### 16.5 Goods Business Rules

| Rule ID | Precondition / Rule / Result | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-GDS-001 | Goods購入開始時、Goodsが販売可能状態・Sales Period内であり、必要数量の在庫を確保可能でなければならない。 | FR-GDS-001〜006 | INV-010-09 |
| BR-GDS-002 | Goods Orderを `PREPARED` とする時点で必要数量を `HELD` Allocationとして確保し、確保失敗時はCheckoutへ進めない。 | FR-GDS-005〜007, FR-GDS-011, FR-GDS-017 | INV-010-01, INV-010-07 |
| BR-GDS-003 | `held_quantity + committed_quantity` は常に `saleable_capacity` 以下でなければならず、並行購入・retryでも在庫超過を成立させない。 | FR-GDS-011, FR-GDS-017 | INV-010-10 |
| BR-GDS-004 | Order確定時、対応Allocationを `COMMITTED` とし、Goods Order Itemを `FULFILLABLE` にする処理を一貫して成立させる。 | FR-GDS-009〜013 | INV-010-02, INV-010-07 |
| BR-GDS-005 | 支払未完了のGoods Order Itemは `PENDING_PAYMENT` であり、会場受け渡し対象として扱ってはならない。 | FR-GDS-013〜015, FR-XFN-028〜029 | INV-010-07 |
| BR-GDS-006 | 支払前Orderが `CANCELED` / `EXPIRED` / `PAYMENT_FAILED` になった場合、対応 `HELD` Allocationを `RELEASED` にして在庫を回復し、同じ遷移で当該Orderの `PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にする（§16.3、§16.4）。 | FR-GDS-017, FR-XFN-027〜028 | INV-010-07, INV-010-10 |
| BR-GDS-007 | Refund単独ではInventoryを自動復元しない。Goods Order Itemの正規取消と未受け渡しを確認した場合だけ在庫復元を成立させる。 | FR-GDS-014〜017, FR-ADM-017, FR-ADM-020 | INV-010-07 |
| BR-GDS-008 | Goods Order ItemのCustomerはOrder Customerと一致し、通常の所有権移転を許可しない。 | FR-GDS-012〜013, FR-MYP-009, FR-XFN-017 | INV-010-08 |
| BR-GDS-009 | Goodsの標準履行方式は会場受け取りであり、配送物流Entityを標準Domainへ追加しない。 | FR-GDS-013, FR-GDS-016 | - |

具体的なLock、Constraint、Isolation、在庫計数SQLは `SPEC-100`、支払・RefundとのMappingは `SPEC-070` が定義する。

## 17. Goods Handoff Domain

### 17.1 Handoff State

各 `Goods Order Item` は1つの `Goods Handoff` を持つ。

```text
Goods Order Item 1 ─── 1 Goods Handoff
```

Handoff Stateは以下とする。

- `PENDING`: まだ受け渡しされていない
- `COMPLETED`: 会場受け渡しが一度成立した
- `VOID`: Goods Order Item取消等により受け渡し対象外

```mermaid
stateDiagram-v2
    [*] --> PENDING: Goods Order Item作成
    PENDING --> COMPLETED: 正規の会場受け渡しが成立
    PENDING --> VOID: Goods Order Item取消等
```

`COMPLETED` はTerminalである。通常操作で `COMPLETED -> PENDING` を許可しない。

### 17.2 Goods Handoff Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-GDS-010 | Handoffを `COMPLETED` にできるのは、Goods Order Itemが `FULFILLABLE` で、Handoffが `PENDING` の場合だけとする。 | FR-GDS-013〜015 | INV-010-10 |
| BR-GDS-011 | 同一Goods Order ItemのHandoffを複数回 `COMPLETED` として成立させてはならない。retry時は既存完了結果を返せるが、新しい受け渡し完了を追加しない。 | FR-GDS-015 | INV-010-10 |
| BR-GDS-012 | Goods Order Itemが `CANCELED` の場合、Handoffを `VOID` とし、新規受け渡しを禁止する。 | FR-GDS-014〜015 | INV-010-07 |
| BR-GDS-013 | `COMPLETED` Handoffを持つGoods Order Itemを通常の取消操作で在庫復元対象にしてはならない。 | FR-ADM-017, FR-ADM-020 | INV-010-07 |

Staff / Administratorのうち誰がHandoff更新可能かは `SPEC-060` / `SPEC-130` が定義する。

## 18. Check-in Domain

### 18.1 Check-inの意味

Check-inは、一回限りのTicket利用権が正規に消費されたBusiness Eventである。

EntryとKaraokeは別Domain Eventとして扱う。

```text
Entry Ticket    1 ─── 0..1 Entry Check-in
Karaoke Ticket  1 ─── 0..1 Karaoke Check-in
```

Check-in Entityは成立後に状態遷移する作業Entityではなく、成立事実を表す不変のBusiness Eventとして扱う。

### 18.2 Entry Check-in

Entry Check-inのPreconditionは以下とする。

- Ticket種別がEntry Ticketである
- Entry Ticketが存在する
- Entry Ticket Stateが `VALID`
- 受付Actorが当該操作を行う権限を持つ
- Entry Ticketの有効期間等、`SPEC-080` が定義する受付条件を満たす

成功時は、Entry Check-inを1件作成し、同じ原子的Business operationでEntry Ticketを `USED` にする。

### 18.3 Karaoke Check-in

Karaoke Check-inのPreconditionは以下とする。

- Ticket種別がKaraoke Ticketである
- Karaoke Ticketが `VALID`
- 対応Reservationが `CONFIRMED`
- 対応Slot / Reservationの日時に対し、受付時間Ruleを満たす
- 受付Actorが当該操作を行う権限を持つ

成功時は、Karaoke Check-inを1件作成し、同じ原子的Business operationでKaraoke Ticketを `USED` にする。

### 18.4 Check-in Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-CHK-001 | Entry Check-inとKaraoke Check-inは異なるDomain operationであり、Ticket typeが一致しない受付を成立させてはならない。 | FR-KRK-026, FR-STF-014, FR-XFN-018 | INV-010-05 |
| BR-CHK-002 | Check-inは対応Ticketが `VALID` の場合だけ成立し、`USED` / `CANCELED` / `EXPIRED` では成立しない。 | FR-STF-003〜006, FR-STF-009〜012, FR-XFN-030〜031 | INV-010-05 |
| BR-CHK-003 | Check-in作成とTicket `VALID -> USED` は同一の原子的Business operationとして成立しなければならない。 | FR-STF-004, FR-STF-007, FR-STF-010, FR-STF-013, FR-XFN-015 | INV-010-05, INV-010-07 |
| BR-CHK-004 | 1 Ticketにつき対応Check-inは最大1件とし、並行Scan・retryで複数成立させてはならない。 | FR-STF-006〜007, FR-STF-012〜013, FR-XFN-015 | INV-010-05, INV-010-10 |
| BR-CHK-005 | 既に `USED` のTicketへのretryは新規Check-inを作らず、既存の利用済み結果として扱う。 | FR-STF-006〜007, FR-STF-012〜013, FR-XFN-031 | INV-010-05, INV-010-10 |
| BR-CHK-006 | `CANCELED` / `EXPIRED` TicketはCheck-in不可であり、受付不能のまま状態を変えない。 | FR-STF-005, FR-STF-011, FR-XFN-030 | INV-010-05 |
| BR-CHK-007 | Karaoke Check-inではReservation日時に基づく受付可否を判定し、通常Rule外の例外受付は明示的な別Capabilityなしに成立させない。 | FR-STF-009〜010, FR-STF-015 | INV-010-05, INV-010-08 |
| BR-CHK-008 | Check-in対象のOwner情報はTicketから導出する。StaffがOwnerを指定してCheck-in対象を差し替えることを許可しない。 | FR-STF-003, FR-STF-009, FR-STF-016 | INV-010-08 |

QR Token形式、Token hash、Scan Request、競合SQLは `SPEC-080` がCanonical Ownerである。

## 19. Notification Domain

### 19.1 Notification Requestの責務

`Notification Request` は、確定済みBusiness Transactionの結果を通知するための再試行可能な要求であり、Order / Ticket / Reservation等の確定条件そのものではない。

通知要求は少なくとも以下の論理関係を持つ。

- 通知種別
- Recipient
- 発生元Business Event / Entity
- 通知内容を再生成または追跡するための参照
- 現在のNotification State

### 19.2 Notification State

- `PENDING`: 送信要求が永続化済みで、配送成功は未確認
- `SENT`: 外部Providerへの送信処理が成功扱いとなった
- `FAILED_RETRYABLE`: 送信失敗が記録され、Business Transactionを再実行せず再試行可能
- `CANCELED`: 業務上送信不要と判断された未送信要求。既存購入権利を変更しない

```mermaid
stateDiagram-v2
    [*] --> PENDING: Business Transaction確定後に通知要求を生成
    PENDING --> SENT: 通知送信成功
    PENDING --> FAILED_RETRYABLE: 通知送信失敗
    FAILED_RETRYABLE --> SENT: 通知のみ再送成功
    FAILED_RETRYABLE --> FAILED_RETRYABLE: 再送失敗
    PENDING --> CANCELED: 送信不要化
    FAILED_RETRYABLE --> CANCELED: 送信不要化
```

### 19.3 Notification Business Rules

| Rule ID | Rule | 関連FR | 関連Invariant |
|---|---|---|---|
| BR-NTF-001 | 購入・予約確定通知は対応Business Transactionが正常Commitした後に送信対象として生成する。 | FR-EML-002〜006 | INV-010-06, INV-010-07 |
| BR-NTF-002 | Notification送信成功をOrder `CONFIRMED`、Ticket発行、Reservation確定、Goods購入成立のPreconditionにしてはならない。 | FR-EML-006〜007, FR-XFN-019 | INV-010-06 |
| BR-NTF-003 | Email送信失敗時はNotificationだけを `FAILED_RETRYABLE` にし、確定済みOrder / Ticket / Reservation / Goods Order ItemをRollback・削除・取消してはならない。 | FR-EML-007, FR-EML-010〜011, FR-XFN-019〜020 | INV-010-01, INV-010-06 |
| BR-NTF-004 | Notification retryはNotification Stateだけを更新し、発生元Business Transactionを再確定してはならない。 | FR-EML-008〜009 | INV-010-02, INV-010-03, INV-010-06, INV-010-10 |
| BR-NTF-005 | 同一の論理通知をretryする場合、元Business Eventとの一意な対応を維持し、新しい購入権利を生成しない。 | FR-EML-008〜009 | INV-010-10 |
| BR-NTF-006 | Email未達でもCustomerはBusiness Databaseの確定済みOrder / Ticket / Reservation / Goods購入を参照可能でなければならない。 | FR-EML-011, FR-MYP-003〜010 | INV-010-01, INV-010-06 |

Template、Provider、Retry回数、Backoffは `SPEC-120` / `SPEC-150` が定義する。

## 20. 時刻・期間・空き状況のBusiness Rule

### 20.1 業務Timezone

すべてのイベント運営上の日時解釈は `Asia/Tokyo` を基準とする。

### 20.2 日付と日時

- 「対象日」は `Asia/Tokyo` のcalendar dateとして扱う。
- Sales Period、Order時刻、Slot開始・終了、Check-in時刻は日時として扱う。
- 日付だけの設定を暗黙に00:00 UTC等へ変換して業務境界としない。

### 20.3 販売期間境界

販売期間は `[starts_at, ends_at)` とする。

### 20.4 Karaoke Slot境界

- Customer利用区間: `[usage_start, usage_end)`
- 整備区間: `[usage_end, cycle_end)`
- 排他的占有区間: `[usage_start, cycle_end)`

隣接Slotは、先行Slotの `cycle_end` と次Slotの `usage_start` が一致してよい。この場合、区間は重複しない。

### 20.5 1時間単位表示への集約

日付・1時間単位の空き状況表示へ変換できるよう、Slotは自身の `usage_start` を基準として `Asia/Tokyo` の1時間bucketへ所属させる。

例として、`10:00 <= usage_start < 11:00` のSlotは10時台bucketへ属する。Slotが時間境界を跨いでも同じSlotを複数bucketへ重複計数しない。

1時間bucketの空き状況は、少なくともそのbucket内に属するSlot数と、`AVAILABLE` かつ販売可能なSlot数から導出できる。具体的なUI表現は `SPEC-050` が定義する。

### 20.6 Time Business Rules

| Rule ID | Rule | 関連FR |
|---|---|---|
| BR-XFN-001 | Business Timezoneは `Asia/Tokyo` とし、販売・Slot・受付の業務境界はこのTimezoneで解釈する。 | FR-PUB-002, FR-KRK-002〜006, FR-KRK-024 |
| BR-XFN-002 | Sales Periodは開始包含・終了非包含とする。 | FR-TKT-002, FR-KRK-007, FR-GDS-004 |
| BR-XFN-003 | Karaoke Slotの排他的占有は利用時間と整備時間の両方を含み、整備時間中に別Customer向けSlotを重ねて販売してはならない。 | FR-KRK-005〜006, FR-KRK-021 |
| BR-XFN-004 | 1時間単位の空き表示はSlot `usage_start` に基づくbucket集約で表現可能でなければならない。 | FR-KRK-002〜004 |

## 21. Failure / Recoveryに必要なDomain State

本章は、詳細Recovery手順ではなく、Domain上追跡すべき状態を定義する。

| Scenario | Domain上の表現 |
|---|---|
| Stripe遷移前 | Order `PREPARED` |
| Checkout開始失敗 | Orderは削除せず `PREPARED` に留まる。必要なAllocation / Holdが有効な限り再試行可能 |
| 決済未完了 | Order `AWAITING_PAYMENT`。有効Ticket / Reservation / Goods履行権は未成立 |
| Webhook反映待ち | Order `AWAITING_PAYMENT`。Browser success表示では確定しない |
| 権威ある支払成功だが内部反映を安全に自動完了できない | Order `REVIEW_REQUIRED` またはConsistency Review Caseを作成。確定済みを装わない |
| Karaoke hold期限切れ | Hold `EXPIRED`、Slotは他条件を満たせば `AVAILABLE` |
| Email送信失敗 | Notification `FAILED_RETRYABLE`。Business Transactionは維持 |
| 外部Service一時障害 | 既存確定Domain Stateを削除せず、対象Order / Notification / Consistency Review Case等で追跡 |
| 人手確認が必要な不整合 | Consistency Review Caseを作成し、対象Entityを削除・捏造せず照合対象として保持 |

### 21.1 Consistency Review Case

Consistency Review Caseは次の条件でのみ使用する。

- 自動retryを続けるだけでは二重確定・二重発行・二重販売の危険がある
- 外部権威情報と内部状態のどちらかを無視して成功/失敗へ決めるのが安全でない
- 既存の確定済み業務データを破壊せず人手確認が必要

このEntityは正常フローの常用状態にしてはならない。具体的なCase分類、解消手順、SLA、Runbookは `SPEC-150`、監査・観測項目は `SPEC-160` が定義する。

## 22. Domain Invariants

### 22.1 DI-030-001 Order Persistence Before External Payment

外部決済へ遷移可能な購入試行には、必ずBusiness Database上のOrderが先に存在する。

Supports: `INV-010-01`

### 22.2 DI-030-002 Exactly-once Logical Order Confirmation

同一Orderは論理的に最大1回だけ `CONFIRMED` となる。再送・retryは既存確定結果を再利用し、新しい確定効果を追加しない。

Supports: `INV-010-02`, `INV-010-10`

### 22.3 DI-030-003 Unique Entitlement Source

Entry Ticketは正規購入数量単位ごとに最大1件、Karaoke ReservationはKaraoke Order Itemごとに最大1件、Karaoke TicketはReservationごとに最大1件である。

Supports: `INV-010-03`, `INV-010-10`

### 22.4 DI-030-004 Entry Capacity Safety

Entry Ticket Offeringの有効Allocation数量と確定販売数量の合計は販売数量上限を超えない。

Supports: `INV-010-01`, `INV-010-10`

### 22.5 DI-030-005 Karaoke Slot Exclusivity

同一排他的Karaoke Slotには有効Holdを最大1件、確定Reservationを最大1件だけ成立させる。

Supports: `INV-010-04`, `INV-010-10`

### 22.6 DI-030-006 Goods Inventory Safety

Goodsの支払前確保数量と確定販売数量の合計は販売可能在庫を超えない。

Supports: `INV-010-10`

### 22.7 DI-030-007 Single-use Ticket

Entry TicketおよびKaraoke Ticketは最大1件の対応Check-inしか持たず、Check-in成立時に `VALID -> USED` を原子的に行う。

Supports: `INV-010-05`, `INV-010-10`

### 22.8 DI-030-008 Notification Independence

Notification失敗はOrder、Ticket、Reservation、Goods購入の確定状態をRollbackしない。

Supports: `INV-010-06`

### 22.9 DI-030-009 Atomic Entitlement Confirmation

Orderを `CONFIRMED` とする場合、当該Order Purposeに必須の権利生成・Allocation確定・Slot確定を中途半端に残さない。

Supports: `INV-010-07`

### 22.10 DI-030-010 Ownership Integrity

自己所有Domain DataのOwnerはServer-sideで検証したBusiness Profileとの関係で決まり、Client指定IDだけでは変更・参照できない。

Supports: `INV-010-08`

### 22.11 DI-030-011 Server-authoritative Pricing

Orderの金額はServer-sideの販売Configurationから決定した購入時Snapshotであり、Client入力だけで確定しない。

Supports: `INV-010-09`

### 22.12 DI-030-012 Retry-safe Domain Effects

外部再送、Client retry、通知retry、並行Scan等に対して、Domain effectは一意な業務原因へ結び付き、重複する権利・販売・受付を作らない。

Supports: `INV-010-10`

### 22.13 DI-030-013 Combined Order Atomicity

Entry TicketとGoodsを含む複合Orderでは、全Itemの支払前確保は全て成立するか何も成立しない。Order確定時も、含まれる全Entry Ticketの発行とAllocation確定、および全Goodsの履行可能化とAllocation確定が全て成立するか、いずれも通常確定として成立しない。支払前の解放も、全Allocationを一括で行う。

Supports: `INV-010-01`, `INV-010-07`, `INV-010-10`

## 23. SPEC-010 System Invariant Traceability

| SPEC-010 Invariant | 主なEntity / State | 主なBusiness Rule / Domain Invariant |
|---|---|---|
| INV-010-01 購入情報を失わない | Order `PREPARED`, Allocation, Consistency Review Case | BR-ORD-001, BR-ORD-010, BR-ORD-014, DI-030-001, DI-030-013 |
| INV-010-02 Orderを二重確定しない | Order `CONFIRMED` | BR-ORD-005〜006, DI-030-002 |
| INV-010-03 Ticketを二重発行しない | Entry Ticket, Karaoke Reservation, Karaoke Ticket | BR-TKT-005〜006, BR-KRK-014, BR-KRK-019〜020, DI-030-003 |
| INV-010-04 Karaoke Slotを二重販売しない | Karaoke Slot `HELD/SOLD`, Karaoke Hold, Reservation | BR-KRK-002〜009, DI-030-005 |
| INV-010-05 QR Ticketを二重利用させない | Ticket `VALID/USED`, Check-in | BR-TKT-009, BR-KRK-023〜024, BR-CHK-001〜007, DI-030-007 |
| INV-010-06 Email失敗で購入確定をRollbackしない | Notification Request | BR-NTF-001〜006, DI-030-008 |
| INV-010-07 決済確定と権利発行を中途半端に残さない | Order `CONFIRMED`, Allocation, Reservation, Ticket | BR-ORD-005〜010, BR-ORD-013〜016, BR-TKT-005, BR-KRK-008, BR-GDS-004, DI-030-009, DI-030-013 |
| INV-010-08 所有権と権限をServer-sideで検証する | Business Profile, all owned entities | BR-USR-001〜007, BR-ORD-002, BR-TKT-008, BR-KRK-021, BR-GDS-008, DI-030-010 |
| INV-010-09 金額をClient入力だけで確定しない | Sales Configuration, Order Item price snapshot | BR-SAL-001〜002, BR-ORD-003, BR-ORD-013, BR-ORD-017〜018, BR-ORD-020, DI-030-011 |
| INV-010-10 外部処理の再送に耐える | Order, Allocation, Hold, Ticket, Handoff, Notification | BR-ORD-006, BR-TKT-003〜006, BR-KRK-004〜010, BR-GDS-003, BR-GDS-011, BR-CHK-004〜005, BR-NTF-004〜005, DI-030-012 |

## 24. SPEC-020 Functional Requirement Traceability

本章は、Domain ModelまたはBusiness Ruleを必要とする `FR-*` を、本書のCanonical要素へ追跡する。純粋な画面Navigation、外部Provider内部処理、URL等は本書で再定義せず、対応するDomain前提だけを示す。

### 24.1 Public / Auth

| Requirement | Domain trace |
|---|---|
| FR-PUB-001〜006, FR-PUB-011 | Event, FAQ Item, Announcement, Publication State, BR-EVT-001〜004 |
| FR-PUB-015 | Sponsor Logo, Publication State, BR-EVT-005 |
| FR-PUB-007〜010 | Entry Ticket Offering, Karaoke Sales Configuration, Goods, Sale Control State, Sales Availability, BR-SAL-001〜005 |
| FR-PUB-012 | BR-USR-001, BR-SAL-005。認証UI詳細はSPEC-040/050/060 |
| FR-PUB-013〜014 | Domain data sourceはEvent / Sales Configuration。Failure UX / NavigationはSPEC-040/050 |
| FR-AUTH-001〜009 | Auth IdentityはNeon Authの責務。Business Profileとの1:1関係はBR-USR-001 |
| FR-AUTH-010〜012 | Business Profile ownership, BR-USR-001, BR-USR-006 |
| FR-AUTH-013 | Customer導出Rule, BR-USR-002 |
| FR-AUTH-014 | 既存Domain state保持, BR-ORD-010, DI-030-001 |

### 24.2 Entry Ticket

| Requirement | Domain trace |
|---|---|
| FR-TKT-001〜006 | Entry Ticket Offering, Sales Period, Purchase Limit, BR-SAL-001〜006, BR-TKT-001 |
| FR-TKT-007〜010 | Order `PREPARED`, BR-ORD-001, BR-TKT-002 |
| FR-TKT-011〜013 | Order state machine, BR-ORD-005〜006 |
| FR-TKT-014〜016 | Entry Sales Allocation, Entry Ticket issuance unit, BR-TKT-005〜006, DI-030-003, DI-030-009 |
| FR-TKT-017〜018 | Order `AWAITING_PAYMENT`, BR-ORD-004, BR-TKT-007 |
| FR-TKT-019〜023 | Entry Ticket Owner, BR-USR-004〜006, BR-TKT-008 |
| FR-TKT-024 | Entry Ticket `CANCELED`, BR-TKT-010〜011 |
| FR-TKT-025 | Entry Sales Allocation, BR-TKT-002〜003, DI-030-004 |
| FR-TKT-026 | Purchase Limit, BR-SAL-006〜007, BR-TKT-004 |

### 24.3 Karaoke

| Requirement | Domain trace |
|---|---|
| FR-KRK-001〜004 | Karaoke Sales Configuration, Karaoke Slot time model, BR-XFN-004 |
| FR-KRK-005〜006 | `usage_start/usage_end/cycle_end`, BR-KRK-001〜002, BR-XFN-003 |
| FR-KRK-007〜009 | Sales Configuration, Purchase Limit, BR-KRK-003, BR-KRK-010 |
| FR-KRK-010〜012 | Karaoke Hold `ACTIVE`, Slot `HELD`, BR-KRK-004〜005, DI-030-005 |
| FR-KRK-013〜016 | Order, Karaoke Hold, BR-ORD-001, BR-ORD-009, BR-KRK-006〜007 |
| FR-KRK-017〜023 | Order confirmation, Slot `SOLD`, Reservation, Karaoke Ticket, BR-KRK-008〜009, BR-KRK-013〜020 |
| FR-KRK-024〜027 | Reservation / Karaoke Ticket ownership and state, BR-KRK-021〜024, BR-ORD-004 |
| FR-KRK-028〜030 | Slot generation/edit state rules, BR-KRK-001〜002, BR-KRK-011〜012 |
| FR-KRK-031 | Reservation / Order / Ticket relations defined in §§14–15 |
| FR-KRK-032 | Normal Domain invariant cannot be bypassed; exception authorization is SPEC-060/130 |

### 24.4 Goods

| Requirement | Domain trace |
|---|---|
| FR-GDS-001〜006 | Goods Sales Configuration, Goods Inventory, BR-GDS-001 |
| FR-GDS-007〜010 | Order state machine, BR-ORD-001, BR-ORD-005〜006, BR-GDS-004 |
| FR-GDS-011, FR-GDS-017 | Goods Sales Allocation, BR-GDS-002〜003, DI-030-006 |
| FR-GDS-012〜013 | Goods Order Item owner and `FULFILLABLE`, BR-GDS-008〜009 |
| FR-GDS-014〜015 | Goods Handoff, BR-GDS-010〜013 |
| FR-GDS-016 | BR-GDS-009 |

### 24.4a Cart / 複合購入

| Requirement | Domain trace |
|---|---|
| FR-CRT-001, FR-CRT-004 | Cart（Domain Entityではない）, BR-ORD-020 |
| FR-CRT-002 | §11.2, BR-ORD-012, BR-ORD-013, BR-ORD-019 |
| FR-CRT-003, FR-CRT-005 | BR-ORD-003, BR-ORD-018, DI-030-011 |
| FR-CRT-006 | BR-USR-001, BR-SAL-005 |
| FR-CRT-007 | BR-ORD-014, BR-ORD-017, BR-ORD-021, DI-030-013 |
| FR-CRT-008 | §11.2, BR-ORD-013 |
| FR-CRT-009 | BR-ORD-015, DI-030-009, DI-030-013 |
| FR-CRT-010 | BR-ORD-016, BR-ORD-009 |
| FR-CRT-011 | BR-ORD-020 |
| FR-CRT-012 | BR-USR-006, DI-030-010 |

### 24.5 Mypage / Admin / Staff / Email

| Requirement | Domain trace |
|---|---|
| FR-MYP-001〜002, FR-MYP-012 | Business Profile ownership, BR-USR-001, BR-USR-006 |
| FR-MYP-003〜010 | Entry Ticket, Karaoke Reservation/Ticket, Order, Goods Order Item ownership relations |
| FR-MYP-011 | Business Profile, BR-USR-001 |
| FR-ADM-001, FR-ADM-019〜020 | Domain操作はBR-USR-007と各State Machineを越えられない。Permission詳細はSPEC-060/130 |
| FR-ADM-002〜008 | Order / Entry Ticketの状態・関係を§§11–12で定義 |
| FR-ADM-009〜013 | Karaoke Slot / Reservationの状態・編集Ruleを§§13–14で定義 |
| FR-ADM-014〜016, FR-ADM-018 | Sales Configuration / Event Domain（Sponsor Logoを含む）を§§8,10で定義 |
| FR-ADM-017 | Goods Handoff / Goods Item state, BR-GDS-010〜013 |
| FR-ADM-021 | `REVIEW_REQUIRED`, Consistency Review Case |
| FR-ADM-022 | 監査可能なDomain event対象。SchemaはSPEC-160 |
| FR-STF-001〜016 | Entry/Karaoke Check-in, Ticket state, BR-CHK-001〜008, BR-USR-007 |
| FR-EML-001 | Auth通知はNeon Auth。Business通知とは別責務 |
| FR-EML-002〜011 | Notification Request state, BR-NTF-001〜006 |
| FR-EML-012 | Template / Retry詳細はSPEC-120/150 |

### 24.6 Cross-functional

| Requirement | Domain trace |
|---|---|
| FR-XFN-001〜004 | Business Profile / Ownership, BR-USR-001〜007 |
| FR-XFN-005〜008 | 上流System Boundaryを継承。本書の業務状態はBusiness Database SoR |
| FR-XFN-009〜013 | Order state machine, unique entitlement source, BR-ORD-001, BR-ORD-005〜007, DI-030-001〜003 |
| FR-XFN-014 | Karaoke Slot exclusivity, DI-030-005 |
| FR-XFN-015 | Check-in atomicity, DI-030-007 |
| FR-XFN-016 | BR-SAL-001, BR-ORD-003, DI-030-011 |
| FR-XFN-017 | Ownership, BR-USR-006, DI-030-010 |
| FR-XFN-018 | BR-KRK-022, BR-CHK-001 |
| FR-XFN-019〜021 | Notification independence, `REVIEW_REQUIRED`, Consistency Review Case, BR-NTF-001〜005, BR-ORD-010 |
| FR-XFN-022〜023 | Event / Sales Configuration, BR-EVT-001〜004, BR-SAL-002〜004 |
| FR-XFN-024 | Domain events and Consistency Review Case are audit/observability sources; schemaはSPEC-160 |
| FR-XFN-025 | Domain operationは認可前提。Permission/Error詳細はSPEC-060/110 |
| FR-XFN-026 | BR-SAL-005〜007, BR-KRK-003〜005, BR-GDS-001〜003 |
| FR-XFN-027〜029 | Order `PREPARED` / `AWAITING_PAYMENT`, BR-ORD-001, BR-ORD-004 |
| FR-XFN-030〜031 | Ticket state / Check-in rules, BR-CHK-002〜006 |
| FR-XFN-032 | `REVIEW_REQUIRED` / Failure state。UXはSPEC-040/050 |
| FR-XFN-033 | Secret詳細はSPEC-140/180。本書ではClient値をAuthorityとしない原則のみ継承 |

## 25. 主要State Machineの禁止事項集約

### 25.1 Order

- 権威ある支払確定なしに `CONFIRMED` にしない
- 必須権利生成が一部失敗した状態で `CONFIRMED` にしない
- Terminal stateを支払前Stateへ戻さない
- retryを新しい確定効果として扱わない

### 25.2 Entry / Goods Allocation

- `RELEASED -> HELD` を同じAllocationで行わない
- `COMMITTED -> HELD` を行わない
- capacity / inventory上限を超える `HELD` を作らない
- 複合Orderで一部のAllocationだけを `HELD` のまま残して他を解放しない
- 複合Orderで一部のItemの権利だけを成立させて `CONFIRMED` にしない
- Karaoke Order ItemをEntry Ticket / Goods Order Itemと同じOrderに含めない

### 25.3 Karaoke Slot / Hold

- `HELD` Slotに2つ目の `ACTIVE` Holdを作らない
- `SOLD` Slotに2つ目のReservationを作らない
- `SOLD -> AVAILABLE` を通常Slot編集で行わない
- `ACTIVE` Holdを別Customerへ付け替えない

### 25.4 Ticket

- `USED` / `CANCELED` / `EXPIRED` から `VALID` へ通常復帰させない
- 同じ正規発行元から2つ目を発行しない
- Entry / Karaoke Ticket typeを相互変換しない

### 25.5 Goods Handoff

- `COMPLETED -> PENDING` を通常操作で行わない
- `VOID -> COMPLETED` を行わない
- `PENDING_PAYMENT` Goodsを受け渡さない

### 25.6 Notification

- Notification retryをOrder confirmation retryとして実行しない
- Email failureを権利取消Triggerにしない

## 26. 下流Canonical Ownerとの境界

| SPEC | SPEC-030から委譲する詳細 |
|---|---|
| SPEC-040 User Flows | Actorごとの画面遷移、成功/失敗/待機/再試行導線、状態表示のUX |
| SPEC-050 Page / Screen Specification | URL、画面一覧、Field、Layout、Navigation、具体表示文言 |
| SPEC-060 Authentication / Authorization | Session、Role Permission Matrix、Admin/Staff細分化、API認可判定 |
| SPEC-070 Order / Payment | Stripe Checkout、Event別Mapping、Webhook処理、Refund、外部決済状態、冪等性実装 |
| SPEC-080 Ticket / QR / Check-in | QR Token形式、hash、Token lifecycle、受付有効期間、Scan競合実装 |
| SPEC-090 Karaoke Reservation | hold具体秒数、Slot生成パラメータ、排他Scope、Checkout期限連携、時間外受付詳細 |
| SPEC-100 Database Design | Table、Column、Type、FK、Unique、Index、Transaction、Lock、Isolation、SQL |
| SPEC-110 API Specification | Endpoint、Request / Response、Zod、HTTP Status、Error code |
| SPEC-120 Email Notification | 通知種別詳細、Template、Provider連携、retryの具体条件 |
| SPEC-130 Admin / Staff | 管理画面操作、Filter、例外Capability、Goods Handoff操作、Slot編集UI |
| SPEC-140 Security | Secret、Threat、Token security、CSRF/CORS等のControl詳細 |
| SPEC-150 Reliability / Error Recovery | Retry回数、Backoff、Reconciliation、Consistency Review解消Runbook |
| SPEC-160 Observability / Audit Log | Audit Event schema、Log、Metric、Trace、Retention |
| SPEC-170 Test Specification | Rule ID / State MachineごとのUnit・Integration・E2E test case |
| SPEC-200 System Acceptance Criteria | 本書Ruleを含む完成システムAcceptance testcase |

下流仕様は、本書のState名・Business Rule ID・Domain Invariantを参照し、同じ概念へ別のCanonical state名を無断で導入してはならない。

### 26.1 複合Order・Sponsor Logo・Profileの下流接続

本節の下流整合事項は各Canonical Ownerの本文へ反映する。UCR提案ではなく、次のOwnerの現行契約を参照する。APIの追加で既存単品購入Operationを廃止しない。

| SPEC | 整合が必要な事項 |
|---|---|
| SPEC-100 | 4値Purpose、明細sourceとAllocation／TicketのFK、複合購入・確定・解放のTransaction、Sponsor Logo、任意Display name |
| SPEC-110 | `API-PUR-CART-001`（単品互換API維持）、`API-PUR-ELG-001`（本人向け参照のみの一括購入可否）、4値Order応答、Logo公開・管理API、Profile更新、Order通知サマリー |
| SPEC-120 | 複合専用の `ENTRY_GOODS_PURCHASE_CONFIRMED` を1件生成し、Entry／Goods双方を1通で通知。所有者向け通知サマリーの射影 |
| SPEC-130 | 外部HTTPS画像URL方式のSponsor Logo管理、4値Purposeの注文表示 |
| SPEC-170 / SPEC-200 | 全Current Canonical `DI-030-*` の100%追跡、複合Orderの確保・確定・解放、Logo公開制御等の個別CaseとAcceptance |

SPEC-070の `PAY-ORD-004` と `PAY-CFM-012〜014` は同じ4値Purpose／複合確定契約を維持する。

## 27. 受入条件

本仕様書は以下をすべて満たす場合に成立する。

1. Event、Business Profile、Sales Configuration、Order、Order Item、Entry Ticket、Karaoke Slot、Karaoke Hold、Karaoke Reservation、Karaoke Ticket、Goods、Inventory、Goods Handoff、Check-in、Notification RequestがDomain上明示されている。
2. Neon Auth IdentityとBusiness Profileが1対1であり、Credentialと業務Profileが分離されている。
3. Customerが独立高権限Roleではなく業務関係から導出される。
4. Orderが外部決済遷移前に `PREPARED` として存在する。
5. Browser redirectだけでOrderを `CONFIRMED` にしない。
6. Order `CONFIRMED` は支払確定だけでなく必須権利生成・割当確定まで一貫して成立した状態である。
7. Order二重確定を防ぐ冪等Ruleがある。
8. Entry Ticket販売数量上限について支払前Allocationを含む上限制約がある。
9. Entry TicketのAccount単位購入制限について確定済み + 有効確保を合算するRuleがある。
10. 正規の複数枚Ticketと同一発行単位の重複Ticketを区別できる。
11. Karaoke Slotが利用時間と整備時間を持ち、標準「15分 + 5分」を表現する。
12. Karaoke HoldとReservationが明確に分離されている。
13. 同一Karaoke Slotの有効Holdと確定Reservationがそれぞれ最大1件である。
14. `SOLD` Slotを通常編集で既存Reservationと不整合にしない。
15. Karaoke ReservationとKaraoke Ticketが1対1である。
16. Entry TicketとKaraoke Ticketが別Domain Typeであり相互Check-inできない。
17. Goods在庫について支払前確保・確定販売を区別し、在庫超過を禁止している。
18. Goods会場受け渡しに `PENDING / COMPLETED / VOID` の一回完了Ruleがある。
19. 支払未確定または取消済みGoodsを受け渡せない。
20. Entry / Karaoke Check-inはTicket `VALID -> USED` と原子的に成立し、Ticketごと最大1件である。
21. Ticket / Reservation / Goods購入のOwnerがOrder Customerと整合し、通常譲渡を許可していない。
22. Business Timezone、販売期間境界、Karaoke Slot時間境界、1時間bucketへの集約Ruleが定義されている。
23. Email失敗がBusiness TransactionをRollbackせず、Notificationだけを再試行できる。
24. Checkout開始失敗、決済未完了、Webhook反映待ち、Karaoke hold失効、Email失敗、人手確認不整合についてDomain上の追跡状態がある。
25. `FR-*` と `INV-010-*` からBusiness Rule / Entity / Stateへ追跡可能である。
26. DB / API / Stripe Event / QR Token / hold具体秒数 / Screen Layout等の下流Canonical Ownerを侵食していない。
27. 外部事実を捏造せずConfigurationとして保持する構造が定義されている。
28. 本書が実装フェーズで分断されていない。
29. 本書が `SPEC-000` のCanonical Owner、depends_on、Upstream Change Request規則に従っている。
30. Order Purposeが `ENTRY_TICKET_PURCHASE`、`KARAOKE_PURCHASE`、`GOODS_PURCHASE`、`ENTRY_GOODS_PURCHASE` の4値であり、Server-sideが決定し、作成後不変である。
31. Karaoke Order ItemがEntry Ticket / Goods Order Itemと同じOrderに含まれない。
32. 複合Orderの支払前確保、確定、解放が全て成立するか何も成立しないRule（All-or-Nothing）がある。
33. CartがDomain Entityではなく、販売確保を行わず、金額・在庫を権威値にしないRuleがある。
34. Sponsor Logoが公開状態を持ち、`PUBLISHED` だけが公開対象になる。
35. 当該Eventに属する全販売設定の `currency` が同一であるRule（`BR-SAL-009`）があり、販売設定の変更と初期データの投入がこれに反する状態を作らず、`currency` の異なるItemを1つのOrderへ束ねない。
36. Entry Ticket Offering、Karaoke Sales Configuration、Goodsの表示名称とOrder Item Snapshotの名称が、trim済みで空でなく、well-formedで、1〜200 Unicode code pointsで、`Cc` を含まないRule（`BR-SAL-010`）があり、販売設定の変更と初期データの投入がこれに反する値を補正せずに拒否し、反する名称のSnapshotを作らず、Ruleを満たす名称を理由に決済の開始を拒否しない。
37. 販売設定の価格、Order Item Snapshotの単価と小計、Orderの合計が、通貨によらず通貨の最小単位で99,999,999以下であるRule（`BR-SAL-011`）があり、販売設定の変更と初期データの投入が上限を超える価格を補正せずに拒否し、上限を超える単価のSnapshotと、上限を超える合計のOrderを作らず、上限を満たす金額を理由に決済の開始を拒否しない。
38. 1つのOrderのOrder Itemの販売対象がすべて同じEventに属するRule（`BR-ORD-021`）があり、異なるEventに属するItemを含むCartの購入開始がOrderを作らずに拒否され、Eventごとに別のOrderへ分けない。
39. Eventの名称がCR・LFを含まないRule（`BR-EVT-006`）があり、Eventの名称の変更と初期データの投入がこれに反する値を補正せずに拒否する。

## 28. 上流仕様変更要求

他仕様書への未反映のUpstream Change Requestはない。

本書の規則の不足を解消する次の要求を、本文へ取り込んだ（`UCR-030-001` はv2.2.0、`UCR-030-002` はv2.3.0、`UCR-030-003` はv2.4.0、`UCR-030-004` はv2.5.0、`UCR-030-005` はv2.6.0、`UCR-030-006` はv2.7.0、`UCR-030-007`・`UCR-030-008` はv2.8.0）。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。

### UCR-030-001 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.2.0`）。プロジェクト所有者の決定（2026-11-19、`SPEC-000` §8の1）。新しいerror code・state・Capability・Operation・DB列・制約は追加していない。
- 対象: SPEC-030（§9.2 Display name）
- 現在の仕様（改訂前）: §9.2 はDisplay nameを、trim後の空文字をNULLへ正規化し、設定値を1〜80 Unicode code pointsとし、内部の `Cc` を拒否すると定めていた。対になっていないsurrogate code point（lone surrogate。General Category `Cs`）を含む値の扱いは定めていなかった。JSONは `"\uD800"` のようなescapeでlone surrogateを表現でき、`JSON.parse` 後の文字列はtrim・長さ・`Cc` の規則をすべて満たす。
- 要求する変更: Display nameの設定値をwell-formedなUnicode文字列（ECMAScript `String.prototype.isWellFormed()` 相当）に限り、well-formedでない値をU+FFFDへの置き換えや除去で補正せず拒否する。trim、空文字→NULL、1〜80 code points、内部 `Cc` の拒否は変更しない。APIでは既存の `400 VALIDATION_FAILED`（`SPEC-110` `API-AUTH-004`）とする。
- 理由: PostgreSQLの `text`（UTF-8）はsurrogate code pointを保持できず、Node.jsのUTF-8 encodeはlone surrogateをU+FFFDへ置き換えるため、現行規則のままでは利用者が送った値と異なる値が成功応答とともに黙って保存される。拒否すれば保存値と応答値が一致し、`SPEC-140` `SEC-API-029` の「正規化後のplain text」の範囲も一意になる。
- 変更しない場合の影響: lone surrogateを含む要求が `200` で成功し、保存値がU+FFFDに変わる。実装ごとに拒否・置換・除去の扱いが分かれ、`TC-API-007-001` の期待値を定められない。
- 影響を受ける可能性がある仕様書: SPEC-050, SPEC-100, SPEC-110, SPEC-140, SPEC-170, SPEC-200
- **本書側反映:** §9.2。
- **残作業:** なし。`SPEC-110 v2.7.0` の `API-AUTH-004`、`SPEC-170 v2.7.0` の `TC-API-007-001` と §78、`SPEC-200 v3.2.0` の `ACC-BIZ-029`、`SPEC-100 v2.4.1` の §14.1の説明文へ反映した。`SPEC-140` `SEC-API-029` と `SPEC-050` `PG-MYP-002` は §9.2 を参照しており、確認の結果、変更を要しない（Webの入力補助は権威検証ではなく、`PG-MYP-002` の長さの権威検証はAPIである）。不正なUTF-8 byte列を含むJSON bodyの扱いはAPI全体の契約であり、本UCRの範囲外である。

### UCR-030-002 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.3.0`、`SPEC-110 v2.18.0`、`SPEC-100 v2.7.0`、`SPEC-130 v2.2.0`、`SPEC-170 v2.11.0`、`SPEC-180 v2.9.1`）。プロジェクト所有者の決定（2026-12-01、`SPEC-000` §8の1）。新しいState・reason・error code・Capability・Operation・DB列・制約は追加していない。
- 対象: SPEC-030（§7.1 Money、§10.5 `BR-SAL-009`、§27 項目35）。関連: `SPEC-070` `PAY-ORD-006`、`SPEC-110` `API-ADM-ENT-SALES-003`・`API-ADM-GDS-004`・`API-ADM-KRK-SALES-003`・`API-PUR-CART-001`、`SPEC-100` §13.5 `DB-SEED-003`、`SPEC-180` §45.3、`SPEC-130` §29.1・§31.2・§32.2。
- 現在の仕様（改訂前）: `PAY-ORD-006` は1 Order内の全Order Itemを同一currencyとし、複数currencyを含むOrderをCheckoutへ進めないと定め、`API-PUR-CART-001` はCart内の全Itemを単一Orderへ束ねる。一方、Entry Ticket Offering、Goods、Karaoke Sales Configurationはそれぞれ `currency` を持ち、管理API 3本（`API-ADM-ENT-SALES-003`、`API-ADM-GDS-004`、`API-ADM-KRK-SALES-003`）はBodyに `currency` を受けるが、他の販売設定と同じ通貨であることを求めていなかった。初期データの投入は `currency` をDBのCHECK（大文字3文字）と同じ条件だけで検証していた（`SPEC-100` `DB-SEED-003`、`SPEC-180` `UCR-180-007` の2026-11-24の決定）。このため、通貨の異なる販売設定を含むCartの購入開始の結果が定まっておらず、`API-PUR-ELG-001` のreasonにも通貨の項目がなかった。
- 要求する変更（運用は1通貨だけを想定する）:
  1. 本書に、当該Eventに属する全販売設定の `currency` が同一であるRuleを置く（`BR-SAL-009`。当releaseのEventは1件。`SPEC-100` `DB-SEED-001`）。特定の通貨には固定しない。
  2. 管理API 3本は、Bodyの `currency` が当該Eventの他の販売設定のいずれの `currency` とも一致しない変更を、既存の `422 DOMAIN_RULE_VIOLATION`（`SPEC-110` §21の「syntactically validだがBusiness Rule不成立」。`409 STATE_CONFLICT` は同時更新・状態の前提の不一致に使う既存の使い分けのまま）で拒否する。他の販売設定の `currency` が揃っていれば、それと異なる値への変更をすべて拒否することになる。他の販売設定に `currency` が2種類以上ある（規則に反した混在）場合は、そのいずれかと同じ値への変更を受け付け、管理者が販売設定を1件ずつ同じ `currency` へ揃えて回復できるようにする。
  3. 初期データの投入は、入力の販売設定（保留の `null` を除く）の `currency` が1種類でない場合と、作成する販売設定の `currency` が当該Eventの既存の販売設定の `currency` と異なる場合に、既存の `FAILED` とする（2026-11-24の「検証はDBのCHECKと同じ条件だけ」の決定を、この点で改める）。
  4. 規則に反してCartのItem（存在しない参照を除く）の `currency` が2種類以上ある場合、`API-PUR-CART-001` は既存の `500 INTERNAL_ERROR` でfail closedとし、Order・Allocation・数量counterの更新・replay記録を残さない。
- 理由: 混在時の応答が仕様になく、実装が推測で決めることになる（`SPEC-190` `DEV-AI-002`）。Entry TicketとGoodsを同じOrderに入れる実装（PR-L1-2c-2）で、混在が初めて起こりうる。運用は1通貨だけを想定しており、混在を入口（管理APIと初期データの投入）で拒否すれば、購入開始で混在が起きるのは規則に反した状態だけになる。その状態はClientが直せない内部の不整合なので、`409` の業務競合や新しいreasonではなく、既存の `500 INTERNAL_ERROR` で止める。
- 検討した別案: (1) Cartで混在を `409 STATE_CONFLICT` と新しいreason（例: 通貨の不一致）で返す案。`API-PUR-ELG-001` のreasonの有限集合とClientの表示を広げ、運用で起こらない状態のための契約を増やすため採らなかった。(2) Cartで通貨ごとに別のOrderへ分ける案。`API-PUR-CART-001` の単一Order・単一Checkoutと `BR-ORD-014` のAll-or-Nothingを変えるため採らなかった。(3) 表をまたぐDBの制約（triggerなど）で強制する案。新しい制約を足すことになり、本UCRの範囲を超えるため採らなかった。(4) 管理APIで、他の販売設定のいずれか1件とでも異なる `currency` への変更を拒否する案。揃った状態では本案と同じ結果になるが、混在した状態ではどの販売設定もどの値へも変更できず、管理APIで回復する手段がなくなるため採らなかった。
- 範囲外として残す事項: 管理APIの変更と初期データの投入を直列化するlockは追加しない。販売設定が当該Eventに1件だけのときに管理APIでその `currency` を変更する処理と、別の販売設定を作る初期データの投入とが同時にcommitすると、混在が残りうる。この場合は、購入開始の `500`（上記4）と、Order Itemの複合FK `(order_id, purpose, currency)`（`SPEC-100` §17）がfail closedの防御となり、管理APIで `currency` を揃えて回復する（上記2のとおり、他の販売設定のいずれかと同じ値への変更は受け付ける。専用の回復コマンドは追加しない）。
- 変更しない場合の影響: 混在時の応答を実装が推測で決める（PR-L1-2c・PR-L1-2c-2の実装は `500` でfail closedとしている）ほかなく、Testの期待値を仕様から導けない。管理画面や初期データの投入で別の通貨を設定でき、その販売設定を含むCartの購入開始が常に失敗する。
- 影響を受ける可能性がある仕様書: SPEC-110（同じ変更で改めた）、SPEC-100（`DB-SEED-003`。同じ変更で改めた）、SPEC-130（§29.1・§31.2・§32.2、§71 項目42。同じ変更で改めた）、SPEC-170（`TST-SEED-003`、§78。同じ変更で改めた。管理APIとCartのTest Case IDは実装のWork Planが割り当てる）、SPEC-180（§45.3の本文は入力の検証を `SPEC-100 §13.5` に委ねており変更不要。§81に本UCRの記録を加えた）、SPEC-070（`PAY-ORD-006` はOrder単位の規則のまま成り立ち、Orderを作る前の扱いは `SPEC-110` が定めるため変更不要）、SPEC-200（`ACC-INF-023`・`ACC-PAY-003` は個別の検証条件を列挙しておらず変更不要）。
- **本書側反映:** §7.1、§10.5 `BR-SAL-009`、§27 項目35。
- **残作業:** 実装は後続のPull Requestで行う。初期データの投入コマンド（`packages/db/src/initial-data`）の検証、`API-PUR-CART-001` の混在時の `500`（PR-L1-2d-2のmountより前）、管理API 3本の検証（各APIのmount時）と、それぞれのTest。

### UCR-030-003 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.4.0`）。プロジェクト所有者の決定（2026-12-02、`SPEC-000` §8の1）。新しいState・error code・Capability・Operation・DB列・制約は追加していない（`CANCELED` は既存のGoods Order Item State）。
- 対象: SPEC-030（§16.3、§16.4、`BR-GDS-006`）
- 現在の仕様（改訂前）: §16.3 はGoods Order Itemの遷移を `PENDING_PAYMENT -> FULFILLABLE`（Order確定と同時）と `FULFILLABLE -> CANCELED`（未受け渡しの正規の取消）だけと定め、支払前にOrderが `CANCELED` / `EXPIRED` / `PAYMENT_FAILED` になった場合のItemの扱いを定めていなかった。`BR-GDS-006` はAllocationの解放だけを定めていた。一方、`SPEC-100` §48 の複合Orderの解放の行は「Goods未払Item取消」を含み、Goods単独の行は含まず、Purposeによって扱いが分かれていた。
- 要求する変更: Orderが支払確定なしに `CANCELED` / `EXPIRED` / `PAYMENT_FAILED` になる遷移（`REVIEW_REQUIRED` からの遷移を含む）と同じtransactionで、当該Orderの `PENDING_PAYMENT` のGoods Order Itemを `CANCELED` にする（Goods単独・複合とも）。在庫は `HELD` の解放で戻し、確定販売数量は変えない。Handoffは確定時に作られるため、このItemにはHandoffを作らず、`VOID` も作らない。
- 範囲外として残す事項: `SPEC-110` `API-GDS-SELF-002` の `handoff` が、Handoffを持たないItem（`PENDING_PAYMENT`、支払前に `CANCELED`）でnullになることは本文に定めがない（本改訂の前から `PENDING_PAYMENT` で生じている空白）。Goodsのself APIをmountする前に別に扱う。§17.1 の「Goods Order Item 1 ─── 1 Goods Handoff」は確定後のItemの関係であり、本改訂で変更しない。
- 検討した別案: Itemを `PENDING_PAYMENT` のまま残し、終端はOrderの状態で表す案（`SPEC-040` §30.2「確定権利として扱わない」の字義どおり）。Goodsの購入一覧（`SPEC-050` §18.11）に取り消した注文のItemが「支払未確定」と出続け、`SPEC-100` §48 の複合の行とGoods単独で扱いが分かれるため採らなかった。
- 理由: 支払前に終端したOrderのItemは受け渡しの対象にならないことが確定しており、`CANCELED`（正規の取消により受け渡し不可）の意味に当たる。Purposeにかかわらず同じ遷移にそろうので、購入一覧・詳細の表示（`SPEC-050` §18.11・§18.12 の「取消済み」。Handoffを持たない `CANCELED` のItemの行を本改訂で加えた）と解放のtransactionを1つの規則で扱える。
- 変更しない場合の影響: Goods単独の解放でItemの扱いを実装が推測で決めることになり、複合Orderと扱いが分かれる。終端したOrderのItemが支払未確定として表示され続ける。
- 影響を受ける可能性がある仕様書: SPEC-100（§48 の解放の行。同じ変更で改めた）、SPEC-070（§27、`PAY-FLR-004`、`PAY-FLR-008`。同じ変更で改めた）、SPEC-040（§30.2。同じ変更で改めた）、SPEC-170（`TC-API-004-003`。同じ変更で改めた）、SPEC-050（§18.11・§18.12 に、Handoffを持たない `CANCELED` のItemの「取消済み」の表示を加えた。Pull Request #133 のレビューによる）、SPEC-110（`API-ORD-003` の明細は `SPEC-110` `UCR-110-019` のとおり。変更不要）。
- **本書側反映:** §16.3、§16.4、`BR-GDS-006`。
- **残作業:** 実装（解放のtransactionでのItemの更新と、`app_api_runtime` の `goods_order_items` へのUPDATE権限）は後続のPull Requestで行う。

### UCR-030-004 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.5.0`、`SPEC-090 v1.2.0`）。プロジェクト所有者の決定（2026-12-07、`SPEC-000` §8の1）。Pull Request #137（`SPEC-070` `UCR-070-001`）のレビューで、`SPEC-090` §10.4 の決定（2026-12-06）と本書の規則の食い違いを指摘されたため。新しいState・error code・Capability・Operation・DB列・制約は追加していない。
- 対象: SPEC-030（§13 `BR-KRK-007`）。関連: `SPEC-090` §10.4・§23 `KRK-REC-001`、`SPEC-070` `PAY-CHK-007`・`PAY-CFM-009`。
- 現在の仕様（改訂前）: `BR-KRK-007` は、Holdの具体期限が終了した後、そのHoldを支払確定権利として使用してはならず、期限後の外部支払結果をRecovery Ruleで扱うと定めていた。
- 要求する変更: Holdの具体期限の後に禁じるのは、そのHoldを根拠とする新しいCheckout（新しいCheckout Attempt・Stripe Session）の作成・提示とする。期限の前に作成済みの既存のCheckout Sessionで、Stripeが当該Sessionの `expires_at` までに受け付けて完了した支払（期限内の支払。`SPEC-070` `PAY-CHK-007`）は、Stripeが受け付けた時刻がHoldの期限の前か後かを問わず、確定の時点でHold / Slotが当該取引に保持されていれば支払確定に使える。期限内の支払に当たらない支払と、Hold / Slotが既に保持されていない場合は、従来どおりRecovery Ruleで扱う（`SPEC-070` `PAY-CFM-009`）。
- 理由: Holdの期限（`hold_expires_at`）はDBの時計、支払・Sessionの完了はStripeの時計で決まり、2つの時計のずれには上限がないため、値の比較では実際の経過順序を保証できない。`SPEC-090` §10.4 は、期限内の支払とHold / Slotの保持で判定し、安全性を、Stripeで当該Sessionから今後支払が成立しないことを確かめるまでHoldを `EXPIRED` にせずSlotを再販売しない規則（`SPEC-070` `PAY-FLR-003`、`SPEC-150` `REL-PAY-008`、`SPEC-090` §23）に置いた。改訂前の本書の規則のままでは、同じ支払が通常確定とRecoveryの両方に当たる。
- 検討した別案: 確定の処理をDBの時刻で `hold_expires_at` より後に行う場合をすべてRecovery（`REVIEW_REQUIRED`）とする案。DBの時刻どうしの比較なので時計のずれの影響は受けないが、期限内に支払ったCustomerでも、Webhookや照合が遅れて `hold_expires_at` を過ぎると `REVIEW_REQUIRED` になり、管理者の対応が必要になるため採らなかった。
- 変更しない場合の影響: `hold_expires_at` の後に確定処理を行う期限内の支払について、`SPEC-090` §10.4 では通常確定、本書と `KRK-REC-001` ではRecoveryとなり、実装とTestの期待値を定められない。
- 影響を受ける可能性がある仕様書: SPEC-090（§23 `KRK-REC-001`。同じ変更で改めた）、SPEC-070（§55 `UCR-070-001` に経緯を記録した）。
- **本書側反映:** §13 `BR-KRK-007`。
- **残作業:** 実装はKaraokeの購入経路をmountするPull Requestで行う。

### UCR-030-005 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.6.0`、`SPEC-100 v2.10.0`、`SPEC-110 v2.21.0`、`SPEC-070 v2.3.0`、`SPEC-130 v2.3.0`、`SPEC-170 v2.14.0`、`SPEC-180 v2.10.1`）。プロジェクト所有者の決定（2026-12-08、`SPEC-000` §8の1）。Pull Request #146（Checkout Attemptの作成・回復）のレビューで、Order Item Snapshotの名称をそのままline itemの名称として渡すと、Stripe Checkoutのアダプターが拒否する名称が仕様上は許されていると指摘されたため。新しいState・reason・error code・Capability・Operation・DB列は追加していない。DBのCHECK制約を4つ追加した（`SPEC-100` `DB-SAL-003`）。Pull Request #147 のレビューで、空白だけの名称がDBのCHECKを通るため、改訂前に作られた空白だけのSnapshotを持つ `PREPARED` のOrderがmigrationを通過し、Checkoutを開始できないまま残ると指摘されたため、プロジェクト所有者の決定（2026-12-11）により、CHECKで前後の空白（空白だけの値を含む）も拒否し、違反する既存の行があればmigrationを止める形に改めた（下の4・7）。
- 対象: SPEC-030（§10.2、§10.5 `BR-SAL-010`、§27 項目36）。関連: `SPEC-100` §15.1〜§15.3・§17・`DB-SAL-003`・§13.5 `DB-SEED-003`、`SPEC-110` §28・`API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004`、`SPEC-070` §8・`PAY-CFM-014`。
- 現在の仕様（改訂前）: Entry Ticket Offering、Karaoke Sales Configuration、Goodsの `name` と、Order Itemの `item_name_snapshot` は、`SPEC-100` で `text NOT NULL` とされるだけで、空白だけの値、長さ、制御文字、well-formedでない値の扱いを定めていなかった（名称のCHECKは `app.events` の `char_length(name) > 0` だけ）。管理API 3本（`API-ADM-ENT-SALES-003`、`API-ADM-KRK-SALES-003`、`API-ADM-GDS-004`）はBodyに `name` を受けるが、値の条件を定めていなかった。初期データの投入は、名称をDBのCHECKと同じ条件だけで検証し、名前の空文字を拒否する規則を足さないとしていた（`SPEC-180` `UCR-180-007` の2026-11-24の決定）。`SPEC-070` §8 はline itemの金額・数量・currencyをOrder Item Snapshotから作ると定めるが、名称の扱いを定めていなかった。一方、Stripe Checkoutのアダプター（Pull Request #122）は、line itemの名称がtrim後に空、250 UTF-16 code unitsを超える、制御文字（C0とDEL）またはlone surrogateを含む場合に、Stripeを呼ばずに入力不正として拒否する。この条件は実装で決めたもので仕様に根拠がなく、正しく作られた `PREPARED` のOrderでも、名称によってはCheckoutを開始できなかった。
- 要求する変更:
  1. 本書に、販売対象3種の表示名称とOrder Item Snapshotの名称の規則を置く（`BR-SAL-010`）。trim後の値と等しく空でないこと、well-formedであること、1〜200 Unicode code pointsであること、`Cc` を含まないこと。§10.2 のKaraoke Sales Configurationの論理情報に、`SPEC-100` §15.2 に既にある表示名称を加える。
  2. 管理API 3本は、Bodyの `name` をtrimしてから検証し、trim後の値を保存する。反する値は既存の `400 VALIDATION_FAILED` とし、どのfieldも変更しない（`SPEC-110` §48.1・§48.2・§47）。
  3. 初期データの投入は、入力の販売設定の `name` を同じ規則で検証し、作成する行にはtrim後の値を保存する。反する値は既存の `FAILED` とする（`SPEC-100` `DB-SEED-003`）。`UCR-180-007` の2026-11-24の決定のうち「名前の空文字を拒否する規則は足さない」を、販売設定の名称についてだけ改める。
  4. DBは、4つの列にCHECK（`char_length` が1〜200、`Cc` の範囲の文字を含まない、先頭と末尾がECMAScript `String.prototype.trim()` の除く文字でない）を置く（`SPEC-100` `DB-SAL-003`）。`trim()` の除く文字はWhiteSpaceとLineTerminatorの25 code points（Node.js 24、Unicode 16.0で確認）であり、PostgreSQLの正規表現で列挙できるため、空白だけの値もDBで拒否する。well-formedでない値だけはDBのCHECKで表さず、2・3と次の5で拒否する（UTF-8の `text` はsurrogate code pointを保持できないため。`SPEC-100` §14.1 の前例と同じ）。
  5. 購入開始は、Order Item Snapshotの名称が規則に反する場合（規則に反して保存された販売対象の名称から作る場合。4のCHECKが有効なら通常は起きないが、Snapshotを作る前に検証する）、Orderを作らずにrollbackし、既存の `500 INTERNAL_ERROR` でfail closedとする（`SPEC-110` §28。`UCR-030-002` と同じ扱い）。`409`・新しいreasonに変換しない。
  6. `SPEC-070` §8 で、line itemの名称はOrder Item Snapshotの名称をそのまま使い、切り詰め・置換・補完しないこと、決済Provider Adapterは `BR-SAL-010` を満たす名称を拒否しないことを定める。
  7. 既存の行は、CHECKを検証付きで追加し（`NOT VALID` のまま残さない）、違反する行が1行でもあればmigrationを失敗させてdeploymentを止め、自動で補正せず、Order Item Snapshotを変更しない（`SPEC-100` §61、`BR-SAL-002`）。違反する行を持つOrderのための新しいState・Operation・回復手順は追加しない。Productionでは本migrationより前に販売設定・Orderの行を作らない（本改訂の時点でProductionは稼働していない）ことを前提とし、合成データだけを持つ環境で違反する行がある場合はDBを作り直して解消する。この前提が成り立たない場合は別の仕様変更で扱う。
- 理由: 名称はStripe Checkoutのline itemとして支払画面に表示され、購入履歴の表示（`SPEC-110` `API-ORD-001`・`API-ORD-003`）にもSnapshotとして使われる。入口（管理APIと初期データの投入）で規則に反する値を拒否し、DBのCHECKと購入開始の検証で守れば、規則に反する名称がOrderまで届かず、アダプターの拒否で支払を始められない状態を作らない。上限は、管理者が入力する必須の表示名称の前例であるSponsor Logoの `display_name`（1〜200 Unicode code points。`SPEC-100` §13.4、`SPEC-110` §47.1）に揃えた。数え方をUnicode code pointsとしたのは、PostgreSQLの `char_length` と一致させ、DBのCHECKで同じ条件を守るためである。Stripeの公開OpenAPI定義（`stripe/openapi` の `spec3.json`、API version `2026-09-30.endive`。2026-12-08に確認）は、Checkout Session作成の `line_items[].price_data.product_data.name` に `maxLength: 5000` を定める。StripeのAPI referenceの本文には上限の記載がなく、`maxLength` の数え方も明記されていないが、200 code pointsはUTF-16で最大400 code units、UTF-8で最大800 bytesであり、どの数え方でも5000を下回る。trim・well-formed・`Cc` の扱いは、Display name（§9.2、`UCR-030-001`）とSponsor Logoの前例に揃えた。
- 検討した別案: (1) アダプターの条件（250 UTF-16 code units、C0とDEL）を仕様へ昇格させる案。実装で決めた値を根拠なく要件にすることになり、DBの `char_length` と数え方が一致せず、`Cc` のC1を含まないため採らなかった。(2) 上限を1〜80 code points（Display nameと同じ）とする案。商品名として短すぎるおそれがあるため採らなかった。(3) 上限を1〜120 code points（すべて4 bytesの文字でも現在のアダプターの250 code unitsに収まる最大）とする案。前例のない値で、アダプターの都合に合わせることになるため採らなかった。(4) trimせず、前後に空白がある値も拒否する案。Display name・Sponsor Logoと扱いが分かれるため採らなかった。(5) DBのCHECKを足さず、入口の検証だけで守る案（`DB-SEED-007` と同じ方針）。SQLを直接使う経路を防げず、Snapshotの防御がなくなるため採らなかった。(6) 規則に反する名称を切り詰め・置換してStripeへ渡す案。Orderと支払画面の名称が食い違い、黙った補正になるため採らなかった。(7) DBのCHECKは長さと `Cc` だけとし、空白だけの値は入口の検証だけで拒否する案（当初の案）。改訂前に作られた空白だけのSnapshotがmigrationを通過し、そのOrderのCheckoutを開始できないまま残るため採らなかった（Pull Request #147 のレビュー）。(8) `item_name_snapshot` のCHECKだけを `NOT VALID` で追加し（新しい行だけを検査）、既存の違反するOrderはCheckoutの継続で検出して、利用者の取消（`SPEC-110` `API-ORD-002`）などの既存の経路で終端させる案。継続時の応答などを新たに定める必要があり、検証されない制約が残るため採らなかった。
- 範囲外として残す事項: EventとKaraoke Exclusive Scopeの `name` はStripeへ渡らないため、本UCRで変えない（`events.name` は `char_length(name) > 0` のまま、Exclusive Scopeは `text NOT NULL` のまま）。Karaoke Order ItemのSnapshotの名称をどう作るか（販売設定の名称だけとするか、Slotの日時を含めるか）は本UCRで定めず、Karaokeの購入経路をmountする前に定める。どの作り方でも、作る名称は `BR-SAL-010` を満たさなければならない。`description` など名称以外のtext列は対象外とする。
- 変更しない場合の影響: 管理画面や初期データの投入で、空白だけ、長すぎる、制御文字を含む名称を設定でき、その販売対象を含むOrderは `PREPARED` のままCheckoutを開始できない（アダプターが入力不正として拒否する）。アダプターの条件が実装の推測のまま残り、管理API・初期データ・アダプターのTestの期待値を仕様から導けない。
- 影響を受ける可能性がある仕様書: SPEC-100（§15.1〜§15.3・§17のCHECK、`DB-SAL-003`、§13.5 `DB-SEED-003`、§70。同じ変更で改めた）、SPEC-110（§28、§47 `API-ADM-GDS-004`、§48.1 `API-ADM-ENT-SALES-003`、§48.2 `API-ADM-KRK-SALES-003`、§61 Acceptance 59、§66。同じ変更で改めた）、SPEC-070（§8、§55。同じ変更で改めた）、SPEC-130（§29.1、§31.2、§32.2、§71 項目43、§78.2。同じ変更で改めた）、SPEC-170（`TST-SEED-003`、`TST-DB-010`、§78。同じ変更で改めた。管理API・購入開始・アダプターのTest Case IDは実装のWork Planが割り当てる）、SPEC-180（§45.3の本文は入力の検証を `SPEC-100 §13.5` に委ねており変更不要。`UCR-180-007` の決定の一部を改めたことを §81 に記録した）、SPEC-140（`SEC-API-029` のmass assignmentの拒否とplain textの扱いは変わらない。変更不要）、SPEC-050（名称の表示は変わらない。変更不要）、SPEC-200（個別の検証条件を列挙しておらず変更不要）。
- **本書側反映:** §10.2、§10.5 `BR-SAL-010`、§27 項目36。
- **残作業:** 実装は後続のPull Requestで行う。(1) 4つのCHECKのmigration（既存の行の検証を含む）とDrizzle schema。(2) 初期データの投入コマンド（`packages/db/src/initial-data`）の名称の検証とそのTest（`SPEC-170` `TST-SEED-003`）。(3) 管理API 3本の名称の検証（各APIのmount時）。(4) 購入開始でのSnapshotの名称の検証と、反する場合の `500`。(5) Stripe Checkoutのアダプター（`packages/providers/stripe`）の名称の条件を `BR-SAL-010` と同じにする（250 UTF-16 code unitsの上限を200 Unicode code pointsへ改め、`Cc` にC1を含める）ことと、アダプターとの連携のTest。

### UCR-030-006 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.7.0`、`SPEC-100 v2.11.0`、`SPEC-110 v2.22.0`、`SPEC-070 v2.4.0`、`SPEC-050 v2.4.0`、`SPEC-130 v2.4.0`、`SPEC-170 v2.15.0`、`SPEC-180 v2.10.2`、`SPEC-140 v2.8.0`）。プロジェクト所有者の決定（2026-12-11、`SPEC-000` §8の1。下の9と版の扱いは、Pull Request #154 のレビューを受けたプロジェクト所有者の決定、2026-12-12）。Pull Request #146（Checkout Attemptの作成・回復）のレビューで、購入開始は単価と合計を `bigint` の範囲で受け付けるのに、Checkoutの入力の変換とStripe Checkoutのアダプターは JavaScriptの安全な整数の範囲しか扱えず、一部の `PREPARED` のOrderでCheckoutを開始できないと指摘されたため。新しいState・reason・error code・Capability・Operation・DB列は追加していない。DBのCHECK制約を6つ追加した（`SPEC-100` `DB-MNY-003`）。各仕様の版はMINORとした（`SPEC-000` §7.2）。上限を超える価格の設定と、合計が上限を超えるOrderの作成は、改訂前の仕様では受け付けられたが、本改訂の時点でProductionは稼働しておらず、上限を超える価格・Orderを持つ既存の運用やデータはない。管理API 3本はまだmountされておらず、購入開始の応答の形・error code・State・Operationも変えない（既存の `400`・`422`・`500` を使う）。このため、既存実装と他の仕様書に大きな再解釈を要求しない（`SPEC-000` §7.1）。従来は有効だった値を拒否する規則を加えた先行の `UCR-030-002`・`UCR-030-005` と同じ扱いである。
- 対象: SPEC-030（§7.1、§10.5 `BR-SAL-011`、§27 項目37）。関連: `SPEC-100` §9 `DB-MNY-003`・§15.1〜§15.3・§16・§17・§13.5 `DB-SEED-003`、`SPEC-110` §28・`API-ADM-ENT-SALES-003`・`API-ADM-KRK-SALES-003`・`API-ADM-GDS-004`、`SPEC-070` `PAY-ORD-007`・§8、`SPEC-050` §14A.1、`SPEC-130` §29.1・§31.2・§32.2。
- 現在の仕様（改訂前）: §7.1 は `Money` の `amount` を「通貨の最小単位による0以上の整数」とし、上限を定めていなかった。`SPEC-070` `PAY-ORD-007` はOrder totalをSnapshotの単価×数量の合計として整数で計算すると定めるだけで、`SPEC-100` は販売設定3種とOrder Itemの `unit_amount`、Orderの `total_amount` を `bigint` の `>= 0` とし、Order Itemの `line_total_amount` を `unit_amount * quantity::bigint` のgenerated columnとしていた。購入開始の数量は1〜2,147,483,647、Itemは最大50件である（`SPEC-110` `API-PUR-CART-001`）。一方、Checkout Attemptの作成で入力を組み立てる変換（Pull Request #146）は、`unit_amount` がJavaScriptの安全な整数（2^53 − 1）を超えると例外とし、Stripe Checkoutのアダプター（Pull Request #122）は、単価と数量が安全な整数でも、単価×数量の合計が安全な整数を超えると、Stripeを呼ばずに入力不正として拒否する。この条件は実装で決めたもので仕様に根拠がなく、正しく作られた `PREPARED` のOrderでも、金額によってはCheckoutを開始できなかった。さらに、Stripeは1回の支払の金額の桁数に上限を設けており（下の理由）、安全な整数の範囲内でもStripe側で拒否されうる。
- 要求する変更:
  1. 本書に、金額の上限の規則を置く（`BR-SAL-011`）。販売設定3種の価格、Order Item Snapshotの単価と小計、Orderの合計は、通貨によらず、通貨の最小単位で0以上99,999,999以下の整数とする。§7.1 に参照を加える。
  2. 管理API 3本は、Bodyの `unit_amount` が上限を超える値を既存の `400 VALIDATION_FAILED` で拒否し、どのfieldも変更しない（`SPEC-110` §47・§48.1・§48.2）。
  3. 初期データの投入は、入力の販売設定の `unit_amount` を同じ上限で検証し、反する値を既存の `FAILED` とする（`SPEC-100` `DB-SEED-003`）。
  4. DBは、販売設定3種とOrder Itemの `unit_amount`、Order Itemの `line_total_amount`、Orderの `total_amount` に、上限のCHECKを置く（`SPEC-100` `DB-MNY-003`）。
  5. 購入開始は、作るSnapshotの単価が上限を超える場合（規則に反して保存された販売設定から作る場合。4のCHECKが有効なら通常は起きない）、Orderを作らずにrollbackし、既存の `500 INTERNAL_ERROR` でfail closedとする（`UCR-030-005` の名称と同じ扱い）。各単価が上限以内でも、作るOrderの合計が上限を超える場合は、Orderを作らずにrollbackし、既存の `422 DOMAIN_RULE_VIOLATION`（`details: null`）とする（`SPEC-110` §28）。`409 STATE_CONFLICT`・`item_failures`・新しいreasonに変換せず、Orderを分けない。
  6. Cart画面は、5の `422` を、Orderが作成されていないこと、合計金額が1回の支払いの上限を超えることとして示し、Cart内容を保持して数量の変更・削除を可能にする（`SPEC-050` §14A.1）。
  7. `SPEC-070` で、Order totalが上限を満たすこと（`PAY-ORD-007`）と、Checkoutの入力の変換と決済Provider Adapterが、上限を満たす単価・小計・合計と、既存の範囲（1〜2,147,483,647）にある数量を拒否せず、金額を検証する場合も `BR-SAL-011` より狭い条件を設けないこと（§8）を定める。金額の上限は数量にはかけない。
  8. 既存の行は、CHECKを検証付きで追加し（`NOT VALID` のまま残さない）、違反する行が1行でもあればmigrationを失敗させてdeploymentを止め、自動で補正せず、Order Item SnapshotとOrderの合計を変更しない（`SPEC-100` §61、`BR-SAL-002`、`SPEC-070` `PAY-ORD-008`）。違反する行を持つOrderのための新しいState・Operation・回復手順は追加しない。前提（Productionでは本migrationより前に販売設定・Orderの行を作らない）と、合成データだけを持つ環境での解消の手順は `UCR-030-005` の7と同じとする。
  9. 購入開始の事前確認（段階3の前の読取り専用の確認。`SPEC-140` `SEC-ABU-029`）は、全対象が購入可能でも、読んだ各対象の現在の単価と要求数量から求めた合計が上限を超える場合は、購入不可の対象がある場合と同じく、段階3の共有商品枠を評価も記録もせずにTransactionへ進む。応答（`422`）はTransactionの判定で決まり、事前確認の結果から応答を決めない。replay・既存の結果への収束の規則は変えない。`API-PUR-ELG-001` にreasonを加えない（`SPEC-140` §99 項目18。Pull Request #154 のレビュー）。
- 理由: Stripeの通貨の文書（`https://docs.stripe.com/currencies` の「最大請求額」。2026-12-11に確認）は、`amount` の上限を桁数で定める。カード決済では、ほとんどのカードが12桁、American Expressがほとんどの通貨で9桁、日本のStripeアカウントで処理するJCB・Diners Club・Discoverが8桁（99,999,999 JPY）であり、カード以外の決済手段では、IDR・COP・INRを除くすべての通貨が8桁（`99999999`）である。本システムの決済はcardだけで（`SPEC-070` §2）、日本で受け付けるカードにはJCB・Diners Club・Discoverが含まれるため、8桁の99,999,999を上限にすれば、受け付けるどのカードでも桁数の上限で拒否されない。通貨は販売設定の値で特定の通貨に固定しない（§7.1）ため、上限は通貨によらない最小単位の値とし、どの通貨でもStripeの桁数の上限以下になる（IDR・COP・INRの上限は本上限より緩い）。Stripeの公開OpenAPI定義（`stripe/openapi` の `spec3.json`、API version `2026-09-30.endive`。2026-12-11に確認）は、Checkout Session作成の `line_items[].price_data.unit_amount` と `line_items[].quantity` を `integer` とするだけで上限を定めず、API referenceの本文にも上限の記載はない。99,999,999はJavaScriptの安全な整数より十分小さく、上限を満たす単価・小計・合計は `Number` で正確に表せるため、Checkoutの入力の変換とアダプターが安全な整数の検査を持っていても、上限を満たすOrderは拒否されない。単価が上限以下なら、数量が `integer` の上限でも小計は `bigint` に収まり、generated columnの計算はoverflowしない（`SPEC-100` `DB-MNY-003`）。合計の超過は購入者が数量の変更または明細の削除で解消でき（各明細の数量が1でも、明細を削除すれば解消できる）、規則に反するデータではないため、`500` ではなく、既存の「syntactically validだがBusiness Rule不成立」の `422 DOMAIN_RULE_VIOLATION`（`SPEC-110` §21）とした。
- 検討した別案: (1) アダプターの条件（JavaScriptの安全な整数）を仕様へ昇格させる案。実装で決めた条件を根拠なく要件にすることになり、Stripeの桁数の上限を超える金額を許したままになるため採らなかった。(2) 上限を999,999,999（9桁。American Expressの上限）とする案。99,999,999 JPYを超える支払がJCB・Diners Club・Discoverで拒否されうるため採らなかった。(3) 上限を999,999,999,999（12桁。ほとんどのカードの上限）とする案。American Express・JCBなどで拒否されうるため採らなかった。(4) 通貨ごとに上限を変える案。通貨を固定していない仕様で通貨ごとの表を持つことになり、追うべきStripeの値が増えるため採らなかった。(5) 合計の超過を `409 STATE_CONFLICT` の `item_failures` に新しいreasonとして返す案。Itemごとの理由ではないため形が合わず、`API-PUR-ELG-001` の理由集合も変わるため採らなかった。(6) 合計の超過を `500 INTERNAL_ERROR` とする案。正しい入力でも起きるのに内部エラーとなるため採らなかった。(7) DBのCHECKを足さず、入口の検証だけで守る案（`DB-SEED-007` と同じ方針）。SQLを直接使う経路を防げず、Snapshotと合計の防御がなくなるため採らなかった。(8) 上限を超える合計を、複数のOrder・Checkoutへ分ける案。Cartの全Itemを1回の支払いにまとめる規則（`SPEC-110` `API-PUR-CART-001`）に反するため採らなかった。(9) 合計が上限を超える要求でも、`UCR-030-002` の通貨の混在と同じく、段階3の共有商品枠を記録したままとする案（当初の案）。通貨の混在は規則に反する状態でしか起きないが、合計の超過は認証済みの利用者が入力で起こせ、在庫を確保しない要求で正規の購入者の枠を埋めて `429` にできるため（`SPEC-140` §99 項目18に反する）採らなかった（Pull Request #154 のレビュー）。(10) 事前確認で合計の超過を見つけたら、その時点で `422` を返す案。Transactionの結果を権威とし、事前確認から応答を決めない規則（`SPEC-140` `SEC-ABU-029` (2)）に反するため採らなかった。(11) 版をMAJORとする案。上の版の扱いのとおり、既存の運用・データ・mount済みのAPIがなく、応答の形も変えないため採らなかった（Pull Request #154 のレビュー）。
- 範囲外として残す事項: 金額の下限（Stripeの最低請求額。JPYは50）と、合計が0のOrderの扱いは本UCRで定めない。Stripeから受け取る金額の列（`app.payment_bindings` の `amount_total` など）とRefundの金額には本規則のCHECKを置かない（Orderの合計との照合は `SPEC-070` `PAY-ORD-009`、`SPEC-100` `DB-MNY-002` が扱う）。カードネットワークや決済手段が桁数より厳しい上限を課す場合（Stripeの文書が言及する）は本規則で予防せず、既存のCheckout開始失敗・支払失敗の扱い（`SPEC-070`）に従う。APIのwireの表現（`SPEC-110` §11 のdecimal string）とDBの型（`bigint`）は変えない。
- 変更しない場合の影響: 管理画面や初期データの投入で、Checkoutの入力の変換・アダプター・Stripeのいずれかが拒否する価格を設定でき、その販売対象を含むOrderや、合計が大きいOrderは `PREPARED` のままCheckoutを開始できない。アダプターの条件が実装の推測のまま残り、管理API・初期データ・購入開始・アダプターのTestの期待値を仕様から導けない。
- 影響を受ける可能性がある仕様書: SPEC-100（§9 `DB-MNY-003`、§15.1〜§15.3・§16・§17のCHECK、§13.5 `DB-SEED-003`、§62の対応表、§70。同じ変更で改めた）、SPEC-110（§28、§47 `API-ADM-GDS-004`、§48.1 `API-ADM-ENT-SALES-003`、§48.2 `API-ADM-KRK-SALES-003`、§61 Acceptance 60、§66。同じ変更で改めた）、SPEC-070（`PAY-ORD-007`、§8、§55。同じ変更で改めた）、SPEC-050（§14A.1、§35。同じ変更で改めた）、SPEC-130（§29.1、§31.2、§32.2、§71 項目44、§78.3。同じ変更で改めた）、SPEC-170（`TST-DB-011`、`TST-SEED-003`、§78。同じ変更で改めた。管理API・購入開始・アダプターのTest Case IDは実装のWork Planが割り当てる）、SPEC-180（§45.3の本文は入力の検証を `SPEC-100 §13.5` に委ねており変更不要。記録を §81 に加えた）、SPEC-140（`SEC-ABU-029`「購入開始の事前確認」(1)・(2)、§99 項目18、§101.10。同じ変更で改めた）、SPEC-150（`500`・`422` は既存の分類のまま。変更不要）、SPEC-200（個別の検証条件を列挙しておらず変更不要）。
- **本書側反映:** §7.1、§10.5 `BR-SAL-011`、§27 項目37。
- **残作業:** 実装は後続のPull Requestで行う。(1) 6つのCHECKのmigration（既存の行の検証を含む）とDrizzle schema。(2) 初期データの投入コマンド（`packages/db/src/initial-data`）の `unit_amount` の検証とそのTest（`SPEC-170` `TST-SEED-003`）。(3) 管理API 3本の `unit_amount` の検証（各APIのmount時）。(4) 購入開始でのSnapshotの単価の検証（`500`）と合計の検証（`422`）、事前確認での合計の判定と段階3の省略（`SPEC-140` `SEC-ABU-029`）、Cart画面の表示（`SPEC-050` §14A.1）。(5) Checkoutの入力の変換（`packages/db/src/transactions/checkout-attempt.ts`）とStripe Checkoutのアダプター（`packages/providers/stripe`）が `BR-SAL-011` を満たす値を拒否しないことの確認と、境界値（99,999,999と100,000,000、合計の境界）を含むアダプターとの連携のTest。上限を超える値をStripeを呼ばずに拒否するかどうかは、実装のWork Planが `SPEC-070` §8 の範囲で決める。

### UCR-030-007 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.8.0`、`SPEC-110 v2.40.0`、`SPEC-050 v2.6.0`、`SPEC-170 v2.23.0`）。プロジェクト所有者の決定（2026-12-29、`SPEC-000` §8の1）。Pull Request #198（PR-L1-4b、Entryの購入の確定transaction）のレビューで、Cartの購入開始は異なるEventに属するItemを1つのOrderへまとめうるのに、確定の通知のrender contextはEventの名称を1つしか持てないと指摘されたため。新しいState・reason・error code・Capability・Operation・DB列・制約は追加していない（既存の `422 DOMAIN_RULE_VIOLATION` を使う）。各仕様の版はMINORとした（`SPEC-000` §7.2）。改訂前の仕様で受け付けられた要求を拒否する規則を加えるが、当releaseのEventは高々1件（`SPEC-100` `DB-SEED-001`、`SPEC-110` `API-RLC-007`）で、Business APIにEventの作成Operationはなく、`API-PUR-CART-001` もまだmountされていないため、既存の運用・データ・mount済みのAPIの再解釈を要求しない（`SPEC-000` §7.1）。
- 対象: SPEC-030（§11.9 `BR-ORD-021`、§24、§27 項目38）。関連: `SPEC-110` `API-PUR-CART-001`・§32.1、`SPEC-050` §14A.1、`SPEC-120` §8.1・§10〜§14・§17.1、`SPEC-150` `REL-PAY-017`、`SPEC-030` `BR-SAL-009`（`UCR-030-002`）。
- 現在の仕様（改訂前）: `API-PUR-CART-001` はCartの全Item（複数のEntry Ticket OfferingとGoods）を単一Order・単一Checkoutへ束ねるが、それらが同じEventに属することを求めていなかった。Orderは `event_id` を持たず、Eventは販売対象（Entry Ticket Offering、Goods）の `event_id` から決まる。一方、Orderの確定の通知（`SPEC-120` §10〜§14）は、件名と本文にEventの名称を入れ、render contextは `event_name` を1つだけ持つ（`SPEC-120` §17.1）。単一Itemの互換経路（`API-PUR-ENTRY-001`、`API-PUR-GDS-001`）とKaraokeの購入（`API-PUR-KRK-001`）はItemが1件なので、Eventをまたがない。
- 要求する変更:
  1. 本書に、1つのOrderのOrder Itemの販売対象がすべて同じEventに属するRuleを置く（`BR-ORD-021`）。
  2. `API-PUR-CART-001` は、transaction Aでlockした後に読めたItem（Entry Ticket Offering、Goods）のうち、販売条件の判定で `NOT_PUBLIC_OR_NOT_FOUND`（`API-PUR-ELG-001`）に当たらないItemの属するEventが2つ以上ある場合、他のItemの販売条件の判定の結果にかかわらず、Order・Allocation・明細・Goods履行拡張を作らず、数量counterを更新せずにrollbackし、既存の `422 DOMAIN_RULE_VIOLATION`（`details: null`）とする。replay記録は残らない。`409 STATE_CONFLICT`・`item_failures`・新しいreasonに変換せず、Eventごとに別のOrderへ分けない。存在しない参照（lock後に読めなかったItem）と非公開のItemは比べる対象に含めない。非公開のItemのEventを判定に使うと、非公開の参照と存在しない参照とで応答が分かれ、非公開のItemの存在が分かってしまう（`SPEC-110` `API-PUR-ELG-001` は非公開／不存在を区別しない。Pull Request #199 のレビュー）。
  3. 2の判定は、`currency` の判定（`UCR-030-002` の `500 INTERNAL_ERROR`）と、Order Item Snapshotの名称・金額の上限の判定（`UCR-030-005`・`UCR-030-006`）より先に行う。`BR-SAL-009` の `currency` の単一化はEventごとの規則なので、Eventをまたぐ場合を除いた後で `currency` が混在していれば、それは `BR-SAL-009` に反した状態である。`currency` の判定でも、2と同じく、存在しない参照と非公開のItemを比べる対象に含めない（`UCR-030-002` が定めた比べる対象を、この点で改める）。非公開のItemの `currency` を比べると、Event Aの公開のItemとEvent Bの非公開のItemで `currency` が異なるcartが、Eventの判定を通った後に `500` となり、同じ参照を存在しない参照に置き換えたcartの `409` と応答が分かれるためである（Pull Request #199 のレビュー）。
  4. 購入開始の事前確認（`SPEC-140` `SEC-ABU-029`）はEventを見ず、段階3の扱いは `UCR-030-002` の `currency` と同じく既存の規則（`SPEC-110` §24.1）のとおりとする。段階3を通過した後に2の `422` となった場合、段階3のcounterは記録済みのままとなる。
  5. Cart画面（`SPEC-050` §14A.1）は、2の `422` を金額の上限の `422`（`UCR-030-006`）と区別できない（どちらも `details: null`）。このため、`422` では、Orderが作成されていないことと、Cartの内容を1回の購入にまとめられないこと（合計金額が1回の支払いの上限を超える、または別のEventの商品が含まれる）を示す。
- 理由: 確定の通知は1つのOrderにつき1通で、件名と本文にEventの名称を1つ入れる。Orderが2つ以上のEventにまたがると、通知のEventの名称を1つに決められず、確定の実装が推測で選ぶことになる（`SPEC-190` `DEV-AI-002`）。購入開始で拒めば、確定・通知・Orderの一覧のどこにも、Eventをまたぐ Orderが現れない。`422` としたのは、本Ruleが要求のItemの組み合わせについての業務規則（`SPEC-110` §21 の「syntactically validだがBusiness Rule不成立」）であり、Eventが2件以上ありうるreleaseでもそのまま成り立つためである。当releaseでは、Eventをまたぐcartは、Eventが2件以上ある規則に反した状態（`DB-SEED-001` の前提が崩れた状態）でしか生じない。このため、事前確認でEventを見なくても、認証済みの利用者が段階3の共有商品枠を埋める手段にはならない（`SPEC-140` §99 項目18）。
- 検討した別案: (1) `UCR-030-002` の `currency` と同じく `500 INTERNAL_ERROR` でfail closedとする案。当releaseではEventが2件以上の状態でしか生じない点は同じだが、本Ruleは要求のItemの組み合わせについての規則であり、Eventが2件以上ありうるreleaseではClientが直せる業務規則の不成立になるため、プロジェクト所有者の決定により採らなかった。(2) `409 STATE_CONFLICT` と新しいreasonで返す案。`API-PUR-ELG-001` のreasonの有限集合とClientの表示を広げ、Itemごとの理由ではないので `item_failures` の形にも合わないため採らなかった。(3) Eventごとに別のOrder・Checkoutへ分ける案。`API-PUR-CART-001` の単一Order・単一Checkoutと `BR-ORD-014` のAll-or-Nothingを変えるため採らなかった。(4) 確定の通知に複数のEventの名称を持たせる案。`SPEC-120` のrender contextと件名の形を変え、当releaseでは起きない状態のために通知の契約を広げるため採らなかった。(5) Orderに `event_id` 列を足し、DBの制約で強制する案。表をまたぐ制約が要り、本UCRの範囲を超えるため採らなかった。(6) 事前確認でもEventを見て、Eventをまたぐcartでは段階3を評価しない案（`UCR-030-006` の金額の上限と同じ扱い）。当releaseでは利用者がEventをまたぐcartを作れないため、事前確認の判定を増やす必要がなく採らなかった。
- 範囲外として残す事項: (1) Eventが2件以上ありうるreleaseでは、事前確認でEventを見て段階3を評価しないか（上の別案6、`SPEC-140` `SEC-ABU-029`）と、Cart画面で金額の上限と区別して示すか（`details` で区別するかを含む）を、そのreleaseの仕様変更で定める。(2) 確定のtransactionで、Orderの販売対象のEventが1つでない場合（本Ruleに反して作られたOrder）の扱いは定めない（`SPEC-110` §32.1、`SPEC-150` `REL-PAY-017` を変えない）。本Ruleが守られていれば起きない。
- 変更しない場合の影響: Eventをまたぐ Orderの確定で、通知のEventの名称を実装が推測で選ぶか、確定が失敗する。購入開始と確定のTestの期待値を仕様から導けない。
- 影響を受ける可能性がある仕様書: SPEC-110（`API-PUR-CART-001`、§61 Acceptance 75、§66。同じ変更で改めた）、SPEC-050（§14A.1、§35。同じ変更で改めた）、SPEC-170（§47.1 の「購入不成立の要求が共有商品枠を消費しない」（`currency` の比べる対象）、§78。同じ変更で改めた。CartのTest Case IDは実装のWork Planが割り当てる）、SPEC-120（render contextの `event_name` は1つのまま。本Ruleで前提が保たれるので変更不要）、SPEC-140（`SEC-ABU-029` は上の4のとおり変更不要）、SPEC-150（`REL-PAY-017` は変更不要）、SPEC-070（`PAY-ORD-006` はOrder単位の通貨の規則のまま成り立ち、Orderを作る前の扱いは `SPEC-110` が定めるため変更不要）、SPEC-100（Orderに列・制約を足さないため変更不要）、SPEC-200（`ACC-BIZ-027` は個別の検証条件を列挙しておらず変更不要）。
- **本書側反映:** §11.9 `BR-ORD-021`、§24、§27 項目38。
- **残作業:** 実装は後続のPull Requestで行う。`API-PUR-CART-001` の購入開始（未実装）でのEventの判定と `422`、そのTest、Cart画面の `422` の表示。

### UCR-030-008 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-030 v2.8.0`、`SPEC-100 v2.16.0`、`SPEC-110 v2.40.0`、`SPEC-130 v2.7.0`、`SPEC-170 v2.23.0`、`SPEC-180 v2.12.1`）。プロジェクト所有者の決定（2026-12-29、`SPEC-000` §8の1）。Pull Request #198 のレビューで、Eventの名称は確定の通知の件名に入り、通知の入力検査は件名に入る値のCR・LFを拒否する（`SPEC-140` `SEC-EML-006`）のに、Eventの名称には改行の制限がなく、改行を含む名称では支払が成功しても確定全体がrollbackされると指摘されたため。新しいState・reason・error code・Capability・Operation・DB列は追加していない。DBのCHECK制約を1つ追加した（`SPEC-100` §13.1 `ck_events_name_single_line`）。各仕様の版はMINORとした（`SPEC-000` §7.2）。改行を含むEventの名称は改訂前の仕様では受け付けられたが、本改訂の時点でProductionは稼働しておらず、`API-ADM-CNT-002` もまだmountされていない（Pull Request #197 で実装中）ため、既存の運用・データ・mount済みのAPIの再解釈を要求しない（`SPEC-000` §7.1）。従来は有効だった値を拒否する規則を加えた先行の `UCR-030-005` と同じ扱いである。
- 対象: SPEC-030（§8.3 `BR-EVT-006`、§27 項目39）。関連: `SPEC-100` §13.1・§13.5 `DB-SEED-003`、`SPEC-110` `API-ADM-CNT-002`、`SPEC-130` §34、`SPEC-180` §45.3、`SPEC-120` §10〜§14・§17.1、`SPEC-140` `SEC-EML-006`。
- 現在の仕様（改訂前）: Eventの `name` は、`SPEC-100` §13.1 で `text NOT NULL`・空でない（CHECK `ck_events_name`。`char_length(name) > 0`）とされるだけで、改行の扱いを定めていなかった。`API-ADM-CNT-002` はBodyに `name` を受けるが、値の条件を定めていなかった。初期データの投入は、Eventの `name` を §13.1 の条件だけで検証していた（`DB-SEED-003`。`UCR-030-005` もEventの名称を対象外とした）。一方、Orderの確定の通知の件名は `【{event_name}】…` であり（`SPEC-120` §10〜§14）、件名にCR・LFを含む入力は拒否する（`SPEC-140` `SEC-EML-006`）。このため、改行を含むEventの名称では、支払が成功しても確定の通知の入力検査で失敗し、確定全体がrollbackされる。
- 要求する変更:
  1. 本書に、Eventの `name` がCR（U+000D）・LF（U+000A）を含まないRuleを置く（`BR-EVT-006`）。
  2. `API-ADM-CNT-002` は、Bodyの `name` がCR・LFを含む場合、既存の `400 VALIDATION_FAILED` とし、どのfieldも変更しない。値を除去・置換で補正しない。
  3. 初期データの投入は、入力の `event` の `name` がCR・LFを含む場合、既存の `FAILED` とし、全体をrollbackする（`SPEC-100` `DB-SEED-003`）。
  4. DBは、新しいCHECK `ck_events_name_single_line`（`name` がCR・LFを含まない）を足す。既存の `ck_events_name` は変えない。既存の行は、CHECKを検証付きで追加し（`NOT VALID` のまま残さない）、違反する行が1行でもあればmigrationを失敗させてdeploymentを止め、自動で補正しない（`UCR-030-005` の7と同じ）。Productionでは本migrationより前に、改行を含む名称のEventを作らない（本改訂の時点でProductionは稼働していない）ことを前提とし、合成データだけを持つ環境で違反する行がある場合は、管理APIやSQLで名称を直すか、DBを作り直して解消する。
- 理由: Eventの名称は確定の通知の件名に入るので、入口（管理APIと初期データの投入）とDBで改行を拒めば、支払が成功した後に通知の入力検査で確定が失敗する状態を作らない。対象をCR・LFに限ったのは、`SEC-EML-006` と通知の入力検査（件名に入る値の検査）が拒否するのがCR・LFだけだからである。既存の `ck_events_name` の条件を改めずに新しいCHECKを足すのは、制約の追加は前のrelease相当のartifactのreadinessの許容範囲にあるが、既存のCHECKの定義の変更は許容範囲の外になるためである（`SPEC-180` `INF-HLT-006`、`SPEC-170` `TST-DB-002` の9）。制約名は、列の名前の後に条件を表す語を付ける既存の命名（`ck_goods_unit_amount_limit` など。`SPEC-100` `DB-MNY-003`）に合わせた。
- 検討した別案: (1) 確定の側で、改行を空白へ置き換えて通知を作る案。保存値と通知の件名が食い違って黙った補正になり、確定の実装（PR-L1-4b）を変えることになるため採らなかった。(2) `BR-SAL-010` と同じ規則（trim、1〜200 Unicode code points、`Cc` の拒否、well-formed）をEventの名称にも適用する案。通知の件名の安全に必要なのはCR・LFの拒否だけで、Eventの名称の長さや他の文字の扱いを本改訂で決める根拠がないため、プロジェクト所有者の決定により採らなかった（下の範囲外の1）。(3) 既存の `ck_events_name` の条件を改める案。上の理由のとおり、CHECKの定義の変更がreadinessの許容範囲の外になるため採らなかった。(4) Entry Ticket Offering・Goodsの名称も対象にする案。通知では件名に入らず、`BR-SAL-010` が既に `Cc`（CR・LFを含む）を拒否しているため、変更を要しない。
- 範囲外として残す事項: (1) CR・LF以外の文字（ほかの `Cc`、U+0085（NEL）、U+2028・U+2029など改行に当たる文字）、前後の空白、長さの上限、well-formedでない値をEventの名称で拒否するかは、本UCRで定めない。`BR-SAL-010` の販売対象の名称の規則に揃えるかを含め、別の仕様変更で扱う。通知の件名の入力検査が拒否するのはCR・LFだけであり、これらの文字は確定を止めない。(2) Eventのほかのtext（`summary`、`venue_name` など）とKaraoke Exclusive Scopeの `name` は対象外とする（件名に入らない）。(3) `SPEC-110` `API-ADM-READ-004` の応答schemaと公開readの応答schemaには本Ruleを加えない（本文の `Cc` を検査しない既存の扱いと同じ。保存値の改行はDBのCHECKで生じない）。
- 変更しない場合の影響: 管理画面や初期データの投入で改行を含むEventの名称を設定でき、その後のすべての購入で、支払が成功しても確定がrollbackされ、確定を再試行しても成功しない。管理API・初期データ・DBのTestの期待値を仕様から導けない。
- 影響を受ける可能性がある仕様書: SPEC-100（§13.1、§13.5 `DB-SEED-003`、§70。同じ変更で改めた）、SPEC-110（`API-ADM-CNT-002`、§61 Acceptance 75、§66。同じ変更で改めた）、SPEC-130（§34.2、§71 項目45、§78.6。同じ変更で改めた）、SPEC-170（`TST-DB-012`、`TST-SEED-003`、§78。同じ変更で改めた。管理APIのTest Case IDは実装のWork Planが割り当てる）、SPEC-180（§45.3の本文は入力の検証を `SPEC-100 §13.5` に委ねており変更不要。§81に本UCRの記録を加えた）、SPEC-120（render contextの `event_name` の条件は変わらない。変更不要）、SPEC-140（`SEC-EML-006` は変わらない。変更不要）、SPEC-050（Eventの名称の表示は変わらない。変更不要）、SPEC-200（`ACC-INF-023` は個別の検証条件を列挙しておらず変更不要）。
- **本書側反映:** §8.3 `BR-EVT-006`、§27 項目39。
- **残作業:** 実装は後続のPull Requestで行う。(1) `ck_events_name_single_line` のmigration（既存の行の検証を含む）とDrizzle schema、そのTest（`SPEC-170` `TST-DB-012`）。(2) 初期データの投入コマンド（`packages/db/src/initial-data`）のEventの名称の検証とそのTest（`SPEC-170` `TST-SEED-003`）。(3) `API-ADM-CNT-002` の `name` の検証（Pull Request #197）。staging・Productionの入力のEventの名称は1行にする。
