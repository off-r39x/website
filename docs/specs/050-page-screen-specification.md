---
spec_id: SPEC-050
title: Page and Screen Specification
version: 2.8.0
status: provisional
depends_on:
  - SPEC-000
  - SPEC-020
  - SPEC-030
  - SPEC-040
related_specs:
  - SPEC-010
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

# 050 Page / Screen Specification

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形における、一般利用者向けWeb UIのPage / Screen、URL / Route、Navigation、主要表示情報、主要Action、画面状態、Domain State別表示、User Flow間遷移を定義する。

本書は `SPEC-020 Functional Requirements`、`SPEC-030 Domain Model & Business Rules`、`SPEC-040 User Flows` を変更・弱化せず、それらを実装可能かつE2E test可能なWeb画面へ変換するCanonical Ownerである。`SPEC-010 System Overview` で定義されたActor、System Boundary、System Invariantは、上流仕様から参照される範囲を維持する。

本書がCanonical Ownerとなるのは少なくとも以下である。

- 一般利用者向けPage / Screen一覧と一意なPage ID
- 一般利用者向けURL / Route
- Page間Navigation
- 各Pageの目的、対象Actor、認証要否
- 各Pageの主要Section、表示Fieldの論理的意味、主要Action
- Cart画面と、共通Header / Footer（Sponsor Logo表示領域を含む）の表示仕様
- ActionのEnabled / Disabled / Hidden条件
- Loading / Empty / Error / Pending / Success / Recoveryの画面表現
- Order、Ticket、Reservation、Karaoke Slot / Hold、Goods Order Item / HandoffのCanonical Stateに対応する利用者向け表示
- Guestが認証必須操作へ進んだ際の認証要求と利用目的の継続
- Mypageにおける本人所有Dataのみの表示境界
- Browser ReturnとBusiness Database上のBusiness Confirmationの画面上の分離
- Responsive WebおよびAccessibility上の最低要件
- `FR-*`、`BR-*`、`DI-030-*`、`UF-*`、`INV-010-*` へのTraceability

本書はRole Permission Matrix、Session内部形式、Stripe Event別処理、API Endpoint / Request / Response / HTTP Status、QR Token内部形式、Karaoke Hold具体秒数、DB Table / Column / Index、Email Template、Administrator / Staff個別運用画面、Recovery Runbookを定義しない。

## 2. 適用範囲

本書は以下の一般利用者向けUIへ適用する。

- 公開Event情報
- Announcement
- Entry Ticket販売・Cartへの追加
- Karaoke販売案内、対象日、1時間単位空き状況、Slot選択、購入開始
- Goods一覧、Goods購入判断、Cartへの追加
- Cart（Entry TicketとGoodsの内容確認・編集と、1回の支払いへの購入手続き）
- 共通Header / Footer、Sponsor Logo表示
- Account登録、Email確認、Login、Logout、Password reset
- 外部決済へ進む購入試行とBrowser Return後のOrder状態確認
- Mypage Overview、Business Profile、Order、Entry Ticket / QR、Karaoke Reservation / Ticket / QR、Goods / Handoff
- Not Found、Authentication required、Authorization / Ownership failure、外部Service一時障害等の一般利用者向け結果

Administrator / Staff向け個別運用画面は `SPEC-130` がCanonical Ownerである。本書は一般利用者領域とのNavigation / Access boundaryと、Customerが当日受付・Goods Handoffで提示または確認する側のUIだけを扱う。

## 3. 前提・依存仕様

- `SPEC-000 Specification Governance`: Canonical Owner、依存関係、仕様決定、Upstream Change Request、識別子等の最上位規則
- `SPEC-020 Functional Requirements`: `FR-*` のCanonical Owner
- `SPEC-030 Domain Model & Business Rules`: Domain Entity、Canonical State、`BR-*`、`DI-030-*` のCanonical Owner
- `SPEC-040 User Flows`: `UF-*`、Success / Failure / Pending / Retry / Resume / RecoveryのCanonical Owner
- `SPEC-010 System Overview`: Actor、System Boundary、System of Record、`INV-010-*` を確認する関連上流仕様

本書は上流Stateを別のBusiness Stateへ再定義しない。画面上では利用者向け日本語ラベルを使用してよいが、必ず対応Canonical Stateを明示する。

## 4. Canonical UI Terms

| Term | 本書での意味 |
|---|---|
| Page | Browser URL / Routeに対応し、単独でNavigation対象となる一般利用者向け画面 |
| Screen State | 同一Page内でDomain State、取得状態、Action結果等に応じて切り替わる表示状態 |
| Public Reference | URLで使用可能な対象参照値。内部DB識別子をそのままセキュリティ境界にはしない |
| Continuation Intent | Guestが認証前に開始した論理的な利用目的。認証後に安全なRouteへ戻すための情報 |
| Purchase Status Page | 外部Checkout前後を含め、既存OrderのCanonical Stateを確認するPage |
| Business Confirmation | Business Database上でOrder `CONFIRMED` と必須権利生成が成立した状態 |
| Browser Return | 外部決済からBrowserが戻った事実。Business Confirmationではない |
| Ownership-safe Detail | 対象識別子だけで表示せず、認証IdentityとOwner関係のServer-side検証を通過した場合だけ表示する詳細Page |
| Inline Failure | Page全体ではなく、取得失敗またはAction失敗したSection内で示す失敗状態 |
| Cart | Entry Ticket OfferingとGoodsの参照と数量だけをBrowserに保持する購入前の補助。Business Databaseには保存せず、販売確保も行わない（`SPEC-030` §11.9） |
| Cart Item | Cartに含まれる1件のEntry Ticket種別またはGoodsと数量 |
| Global Header / Global Footer | 全一般利用者向けPageで共通に表示するHeaderとFooter |
| Sponsor Logo | 運営が公開対象とした協賛ロゴ。共通Footerに表示する |

## 5. URL / Route設計原則

### 5.1 Route namespace

一般利用者向けRouteは次のnamespaceを使用する。

- 公開Event情報: `/`, `/announcements/*`
- Entry Ticket: `/entry`
- Karaoke: `/karaoke/*`
- Goods: `/goods/*`
- Cart: `/cart`
- Authentication / Account: `/account/*`
- 購入状態: `/purchase/orders/*`
- Mypage: `/mypage/*`
- System error surface: unmatched routeまたは認証・認可結果に対応する専用画面

### 5.2 Identifier rule

`{announcement_ref}`、`{slot_ref}`、`{goods_ref}`、`{order_ref}`、`{ticket_ref}`、`{reservation_ref}`、`{goods_item_ref}` は、Browserから対象を参照するための値であり、**知っていること自体を権限根拠にしてはならない**。

- 公開対象EntityのReferenceは公開に適した識別子を使用する。
- Owner限定EntityのReferenceは推測困難性だけに依存せず、Server-side Ownership検証を必須とする。
- 内部DB主キーをそのまま公開するかどうか、Referenceの具体形式は `SPEC-100` / `SPEC-110` と整合させるが、本書のRoute意味は変更しない。
- URL QueryやContinuation IntentにSecret、Credential、QR Token、支払機微情報を含めない。
- Cartが保持するEntry Ticket OfferingおよびGoodsの参照は公開対象の参照であり、権限根拠にならない。

### 5.3 RouteとAPIの分離

本書のRouteはBrowser NavigationのCanonical定義であり、API Endpoint構造を意味しない。Route名をそのままAPI pathへ複製する必要はない。

### 5.4 静的SPAの直接アクセス

本UIはCloudflare Pagesから配信するVite+React+React Routerの静的SPAでありSSRを行わない。列挙済みRouteへの直接アクセス・refreshでは同じSPA shellへfallbackし、React Routerが既存URLを解決する。fallbackはCloudflare Pages配信設定で成立させる。静的shellに個人Data・保護Dataを含めない。保護Pageは初期表示をLoading/認証確認中とし、Railway Hono APIがBearer JWTを検証して認可済みDataを返した後だけ保護Dataを描画する。API検証前に保護Dataを表示しない。API待機中はLoadingを示し、取得失敗をEmptyとして扱わない。

## 6. Page ID体系

| Prefix | Category |
|---|---|
| `PG-PUB-*` | 公開Event / Announcement |
| `PG-AUTH-*` | Account / Authentication |
| `PG-TKT-*` | Entry Ticket販売 |
| `PG-KRK-*` | Karaoke販売・Slot選択 |
| `PG-GDS-*` | Goods販売 |
| `PG-CRT-*` | Cart |
| `PG-MYP-*` | Mypage / Owner限定Data |
| `PG-XFN-*` | Purchase status / Cross-functional / System failure |

同じPageへ複数IDを割り当てず、同じIDを別Pageへ再利用しない。

## 7. Page一覧

| Page ID | Page名 | Route | Primary Actor | Auth | 主なUF |
|---|---|---|---|---|---|
| `PG-PUB-001` | Event Home | `/` | Guest / Authenticated User | 不要 | `UF-PUB-001` |
| `PG-PUB-002` | Announcement List | `/announcements` | Guest / Authenticated User | 不要 | `UF-PUB-001` |
| `PG-PUB-003` | Announcement Detail | `/announcements/{announcement_ref}` | Guest / Authenticated User | 不要 | `UF-PUB-001` |
| `PG-TKT-001` | Entry Ticket Sales | `/entry` | Guest / Authenticated User | 閲覧・Cart追加は不要 | `UF-PUB-001`, `UF-CRT-001`, `UF-TKT-001` |
| `PG-KRK-001` | Karaoke Sales Guide | `/karaoke` | Guest / Authenticated User | 閲覧不要 | `UF-PUB-001`, `UF-KRK-001` |
| `PG-KRK-002` | Karaoke Day Schedule | `/karaoke/schedule/{date}` | Guest / Authenticated User | 閲覧不要 | `UF-KRK-001` |
| `PG-KRK-003` | Karaoke Slot Detail | `/karaoke/slots/{slot_ref}` | Guest / Authenticated User | 閲覧不要、購入開始は必要 | `UF-PUB-002`, `UF-KRK-001`, `UF-KRK-002` |
| `PG-GDS-001` | Goods List | `/goods` | Guest / Authenticated User | 閲覧不要 | `UF-PUB-001`, `UF-GDS-001` |
| `PG-GDS-002` | Goods Detail / Cart追加 | `/goods/{goods_ref}` | Guest / Authenticated User | 閲覧・Cart追加は不要 | `UF-CRT-001`, `UF-GDS-001` |
| `PG-CRT-001` | Cart | `/cart` | Guest / Authenticated User | 閲覧・編集は不要、購入手続きは必要 | `UF-CRT-001`, `UF-PUB-002`, `UF-TKT-001`, `UF-GDS-001` |
| `PG-AUTH-001` | Account Registration | `/account/register` | Guest | 不要 | `UF-AUTH-001`, `UF-PUB-002` |
| `PG-AUTH-002` | Email Verification | `/account/email-verification` | Account登録済みUser | 条件依存 | `UF-AUTH-002` |
| `PG-AUTH-003` | Login | `/account/login` | Guest | 不要 | `UF-AUTH-003`, `UF-PUB-002`, `UF-AUTH-007` |
| `PG-AUTH-004` | Password Reset Request | `/account/password-reset` | Guest / Login不能User | 不要 | `UF-AUTH-005`, `UF-AUTH-007` |
| `PG-AUTH-005` | Password Reset Completion | `/account/password-reset/complete` | Reset Flow中User | 認証基盤の正規reset contextを必要とする | `UF-AUTH-005` |
| `PG-XFN-001` | Purchase Status | `/purchase/orders/{order_ref}` | Authenticated User / Customer | 必要 | `UF-TKT-001`, `UF-KRK-002`, `UF-GDS-001`, `UF-CRT-001`, `UF-XFN-001`, `UF-XFN-003`, `UF-XFN-004` |
| `PG-MYP-001` | Mypage Overview | `/mypage` | Authenticated User / Customer | 必要 | `UF-MYP-001` |
| `PG-MYP-002` | Business Profile | `/mypage/profile` | Authenticated User | 必要 | `UF-AUTH-006`, `UF-MYP-001`, `UF-MYP-002` |
| `PG-MYP-003` | Order List | `/mypage/orders` | Authenticated User | 必要 | `UF-MYP-001` |
| `PG-MYP-004` | Order Detail | `/mypage/orders/{order_ref}` | Authenticated User / Customer | 必要 | `UF-MYP-001`, `UF-MYP-002`, `UF-XFN-001`, `UF-XFN-002`, `UF-XFN-003` |
| `PG-MYP-005` | Entry Ticket List | `/mypage/entry-tickets` | Customer | 必要 | `UF-MYP-001` |
| `PG-MYP-006` | Entry Ticket Detail | `/mypage/entry-tickets/{ticket_ref}` | Customer | 必要 | `UF-MYP-001`, `UF-MYP-002`, `UF-CHK-001` |
| `PG-MYP-007` | Entry QR | `/mypage/entry-tickets/{ticket_ref}/qr` | Customer | 必要 | `UF-MYP-001`, `UF-CHK-001` |
| `PG-MYP-008` | Karaoke Reservation List | `/mypage/karaoke` | Customer | 必要 | `UF-MYP-001`, `UF-KRK-003` |
| `PG-MYP-009` | Karaoke Reservation Detail | `/mypage/karaoke/{reservation_ref}` | Customer | 必要 | `UF-MYP-001`, `UF-MYP-002`, `UF-KRK-003`, `UF-CHK-002` |
| `PG-MYP-010` | Karaoke QR | `/mypage/karaoke/{reservation_ref}/qr` | Customer | 必要 | `UF-MYP-001`, `UF-KRK-003`, `UF-CHK-002` |
| `PG-MYP-011` | Goods Purchase List | `/mypage/goods` | Customer | 必要 | `UF-MYP-001`, `UF-GDS-002` |
| `PG-MYP-012` | Goods Purchase Detail | `/mypage/goods/{goods_item_ref}` | Customer | 必要 | `UF-MYP-001`, `UF-MYP-002`, `UF-GDS-002` |
| `PG-XFN-002` | Not Found | unmatched public/application route | Guest / Authenticated User | 不要 | `UF-PUB-001`, `UF-MYP-002` |
| `PG-XFN-003` | Access Denied / Ownership Failure | authorization failure surface | Authenticated User | 必要 | `UF-MYP-002` |

## 8. Global Navigation

### 8.1 Primary Navigation

全一般利用者向けPageは、ResponsiveなPrimary Navigationから少なくとも以下へ到達可能にする。

- Event: `PG-PUB-001`
- Entry Ticket: `PG-TKT-001`
- Karaoke: `PG-KRK-001`
- Goods: `PG-GDS-001`
- Cart: `PG-CRT-001`
- AccountまたはMypage

### 8.2 Guest表示

Guestには以下を表示する。

- Event
- Entry Ticket
- Karaoke
- Goods
- Cart
- Login
- Account登録

GuestにMypage内の本人Dataリンク、Logout、Administrator / Staff操作を表示しない。ただしUI非表示は認可境界ではない。

### 8.3 Authenticated User表示

Authenticated Userには以下を表示する。

- Event
- Entry Ticket
- Karaoke
- Goods
- Cart
- Mypage
- Account menu: Profile、Order、Entry Ticket、Karaoke、Goods、Logout

Customerは独立Roleではないため、「Customer roleを持つからNavigationが解禁される」という実装にしない。各購入Dataが0件でもAuthenticated UserはMypage各一覧へ到達でき、Empty Stateを確認できる。

### 8.4 Administrator / Staff境界

一般利用者Navigationに高権限操作を埋め込まない。Administrator / Staff用の運用領域へのEntry Pointを提供する場合、Server-sideで権限が確認されたActorにだけ補助Linkを表示してよいが、運用領域のRoute・画面・Field・Actionは `SPEC-130` が定義する。Link非表示だけをアクセス制御に使用してはならない。

### 8.5 Global Header / Global Footer

**Global Header**

- 全一般利用者向けPageで表示し、Pageをscrollしても到達できる固定表示とする。
- 少なくとも以下を含む: サイト名（`PG-PUB-001` へのLink）、Primary Navigation（§8.1）、Cart、Account / Login。Primary Navigationはメニューボタンの操作で開閉する形式で提供する（下記）。
- 主要CTA「チケットを購入する」を常時表示し、`PG-TKT-001` へ遷移する。GuestとAuthenticated Userの両方に同じCTAを表示する。
- Cartには、Cart内の合計数量を数字（テキスト）で示す。0件のときは数字を表示しない。数字は色や形状だけに依存せず、アクセシブルな名称でも伝える。
- Primary Navigation（Event、Entry Ticket、Karaoke、Goods）は、Mobile・Desktopを問わず、メニューボタンを操作したときに開き、そこから選択できる形式にする。メニューは常時展開しない。
- メニューボタンは、開閉状態をプログラム上で伝え（`aria-expanded` 相当）、Keyboardで開閉でき、Escape等で閉じられ、閉じた後はメニューボタンへFocusを戻す。選択またはPage遷移でメニューを閉じる。メニューの項目はNavigationであり、Linkとして提供する（§25）。Drawer等のDialogを使用する場合は§25のDialog / Drawer要件を満たす。
- Cart、主要CTA、Login / Mypageはメニュー内に隠さず、Header上に常時表示する。Flow完遂に必要な到達性を失わせない。
- サイト名のLinkは `PG-PUB-001` へ遷移する。すでに `PG-PUB-001` を表示している場合は、Pageの先頭へscrollする。このscrollは、修飾キー（Ctrl / Cmd / Shift / Alt）を伴わない主ボタンのクリックとKeyboardの操作（Enter）に適用する。修飾キーを伴うクリックと主ボタン以外のクリックでは、ブラウザ標準のLink動作（新しいタブやウィンドウで開く等）を妨げず、scrollしない。

**Floating Ticket Button**

- 全一般利用者向けPageのうち、`PG-TKT-001`、`PG-CRT-001`、Authentication Page（`PG-AUTH-*`）、Mypage（`PG-MYP-*`）、`PG-XFN-001` を除くPageで、画面の右下に固定表示し、Pageをscrollしても追従する。
- Linkであり、`PG-TKT-001` へ遷移する。Global Headerの主要CTAを置き換えず、補助として併存する。
- ラベルは主要CTAとは別に定義する。表示の見た目と文言は差し替え可能にし、本書では文言を固定しない。
- 他のContent・Footer・Sponsor Logo領域・操作要素を覆って到達不能にしない。Mobileではsafe areaを考慮する。
- Administrator / Staffの運用領域、開発用領域では表示しない。

**Global Footer**

- 全一般利用者向けPageで表示する。
- 少なくとも以下を含む: Event名称、Primary Navigation相当のLink、Sponsor Logo領域。
- Administrator / Staffの運用領域へのEntry Pointは§8.4に従う。

**Sponsor Logo領域**

- `PUBLISHED` のSponsor Logoだけを、運営が設定した表示順に表示する（`BR-EVT-005`）。
- 各Logoは表示名称をアクセシブルな名称（代替テキスト）として持つ。リンク先が設定されている場合は、外部へ遷移するLinkであることが利用者に分かるようにする。
- 公開対象が0件の場合、Sponsor Logo領域を表示しない。
- 取得に失敗した場合、Sponsor Logo領域を表示せず、「協賛なし」等の0件を示す表示にしない。他のContentとNavigationの表示・操作を妨げない。
- Logo画像が読み込めない場合は表示名称をテキストで表示する。

取得は `API-PUB-012` を使用する。外部HTTPS画像URLだけを使用し、`SPEC-140` の許可origin／CSPと `referrerpolicy="no-referrer"` に従う。画像やリンクをServer-side proxyしない。外部リンクは `rel="noopener noreferrer"` を付ける。管理契約は `SPEC-130` `PG-ADM-027` に委譲する。

Trace: `FR-PUB-011`, `FR-PUB-014〜015`, `FR-CRT-001`, `BR-EVT-005`, `UF-PUB-001`, `UF-CRT-001`.

## 9. 共通Page State仕様

### 9.1 Loading

- Main Contentの初回取得中はLoadingであることを明示する。
- Loading表示中に「0件」「売り切れ」「利用不可」「購入失敗」等のBusiness outcomeを仮表示しない。
- Skeleton等を使用してよいが、確定値に見える金額、在庫数、予約日時を仮データで表示しない。
- Action送信中は対象Actionを重複実行しにくい状態にし、「処理中」をテキストでも示す。

### 9.2 Empty

Emptyは**正常取得が成功し、対象Dataが0件であると確認できた場合だけ**使用する。

例:

- Announcementが0件
- 本人Orderが0件
- 本人Entry Ticketが0件
- 選択日の販売対象Slotが0件

取得失敗をEmptyへ変換してはならない。

### 9.3 Error

Errorは少なくとも次を区別する。

- 公開情報取得Failure
- Authentication failure
- Authorization / Ownership failure
- Purchase start failure
- Checkout start failure
- External Service一時障害
- Not Found

Error表示には、失敗した対象、未成立であるBusiness operation、実行可能なRecovery Actionを示す。内部例外、秘密情報、他者Dataの存在確認につながる情報は表示しない。

### 9.4 Pending

Pendingは成功でも失敗でもない。特にOrder `AWAITING_PAYMENT`、Order `REVIEW_REQUIRED`、外部Serviceによる一時的な確認不能をSuccess UIに流用しない。

### 9.5 Success

購入SuccessはOrder `CONFIRMED` とPurposeごとの必須権利成立をBusiness Databaseから取得できた場合だけ表示する。Browser Return、外部Checkout画面の文言、Client保持値だけを根拠にSuccessへ遷移しない。

### 9.6 Retry / Resumeの4分類

| UI Action | 意味 | 新しいOrder等を作るか |
|---|---|---|
| 状態を再確認 | 同一Order / 同一Entityの現在状態を再取得 | 作らない |
| 支払い開始を再試行 | `PREPARED` の同一OrderでCheckout開始だけを再試行 | 新Orderを作らない |
| もう一度購入する | TerminalなOrder後に現在の販売条件から新しいBusiness Attemptを開始 | 新Orderを作る |
| Slotを選び直す | Hold失効・競合後に現在の空き状況から新しいSlot / Holdを取得する | 新Hold、新Orderになり得る |

Button labelと処理意味を混同してはならない。

## 10. Authentication Continuation

### 10.1 Guestが認証必須Actionを開始した場合

GuestがCartからの購入手続き、Karaoke購入、Mypage等の認証必須Actionを開始した場合、`PG-AUTH-003` Loginまたは `PG-AUTH-001` Account Registrationへ遷移する。Cartへの追加・数量変更・削除・閲覧はGuestにも許可する認証不要のActionであり、認証要求の対象ではない。

認証要求UIは次を明示する。

- 当該操作にはLoginが必要であること
- LoginまたはAccount登録を選べること
- 認証しない場合は元の公開Pageへ戻れること

### 10.2 Continuation Intent

認証前の利用目的は、Secretや購入権利そのものではなく、**論理的な復帰先**として保持する。

例:

- Cartの購入手続き（Entry Ticket / Goods） → `PG-CRT-001` へ復帰。Cart内容（参照と数量）はBrowser側のCartに保持され、Continuation Intentには含めない。保持・clearは `FR-CRT-012` に従う。
- Karaoke Slot購入 → `PG-KRK-003` の対象Slotへ復帰
- Mypage → `PG-MYP-001` へ復帰

認証完了後も、販売状態、在庫、Slot、Purchase Limitは再検証する。認証前の表示を購入保証として扱わない。

### 10.3 Unsafe continuationの禁止

Continuation Intentに以下を保存して復元してはならない。

- Clientが決めた決済金額
- Cartに保持された価格・在庫・販売可否
- Clientが決めたOwner
- 支払成功結果
- 期限切れHoldを復活させる情報
- Authorizationを迂回する他者Data参照

## 11. 公開Page仕様

### 11.1 `PG-PUB-001` Event Home

- **Route:** `/`
- **Primary Actor:** Guest / Authenticated User
- **Authentication:** 不要
- **対応UF:** `UF-PUB-001`
- **Purpose:** Event参加判断に必要な公開情報と主要機能への起点を提供する。
- **Entry Condition:** なし。

**Main Content（上から順に配置する）**

1. Hero Section
   - Event名称
   - 開催日時の要約（設定済み開催日時または開催期間。表示Timezoneは `Asia/Tokyo`）
   - 会場名称
   - 主要CTA「チケットを購入する」 → `PG-TKT-001`
   - Key Visual等の装飾画像はデザイン素材であり、任意とする。素材が未設定または取得できない場合も、文字情報だけでHero Sectionが成立する。
2. 最新Announcement Section（NEWS）
   - `PUBLISHED` Announcementの新しいものを、公開日付き、少数件で抜粋
   - 「すべて見る」 → `PG-PUB-002`
3. Sales Shortcut
   - Entry Ticket
   - Karaoke
   - Goods
4. Event概要Section
   - Event名称
   - 概要
5. 開催日時Section
   - 設定済み開催日時または開催期間
   - 表示Timezoneは `Asia/Tokyo`
6. 会場・アクセスSection
   - 会場名称
   - 会場案内
   - アクセス情報
7. 注意事項Section
   - 公開中の注意事項
8. FAQ Section
   - `PUBLISHED` FAQのみ
   - 質問と回答

Sponsor Logoは共通Footer（§8.5）に表示し、本Page固有のSectionとして重複配置しない。Section順序と必須要素は本書で固定し、色・書体・余白・装飾等の視覚表現は固定しない（§24.3）。

**Primary Action**

- チケットを購入する → `PG-TKT-001`（Hero Section。Global Headerの主要CTAと同じ遷移先）
- Entry Ticketを見る → `PG-TKT-001`
- Karaokeを見る → `PG-KRK-001`
- Goodsを見る → `PG-GDS-001`

**State**

- Loading: Sectionごとに未取得表示。
- Empty: FAQ / Announcementが正常に0件の場合のみ「現在公開中の情報はありません」。
- Error: Event基本情報取得FailureはPage-level error。FAQ / Announcement等の部分取得失敗はSection-level errorにして他の正常Sectionを保持してよい。Sponsor Logoの取得失敗は§8.5に従う。
- 未設定外部事実: 未設定値を推測表示しない。該当Sectionを「未設定」と断定せず、公開対象として返されていない場合は非表示または運営設定に基づく案内にする。

**Navigation In:** すべての一般利用者向けGlobal Navigation。

**Security Boundary:** `DRAFT` / `ARCHIVED` FAQ / Announcementを表示しない。

**Trace:** `FR-PUB-001〜006`, `FR-PUB-011`, `FR-PUB-013〜015`, `BR-EVT-001〜005`, `BR-XFN-001`, `UF-PUB-001`, `INV-010-08`.

### 11.2 `PG-PUB-002` Announcement List

- **Route:** `/announcements`
- **Actor:** Guest / Authenticated User
- **Auth:** 不要
- **対応UF:** `UF-PUB-001`
- **Purpose:** 公開中Announcementを時系列に閲覧できるようにする。

**Fields:** 公開日、タイトル、短い概要または本文冒頭の要約。`PUBLISHED` のみ。

**Action:** Announcement選択 → `PG-PUB-003`。

**State:** Loading、正常0件Empty、取得Failureを区別する。取得Failureを0件表示にしない。

**Trace:** `FR-PUB-006`, `FR-PUB-013`, `BR-EVT-002`, `UF-PUB-001`, `INV-010-08`.

### 11.3 `PG-PUB-003` Announcement Detail

- **Route:** `/announcements/{announcement_ref}`
- **Actor:** Guest / Authenticated User
- **Auth:** 不要
- **対応UF:** `UF-PUB-001`
- **Purpose:** 1件の公開Announcement全文を表示する。

**Fields:** 公開日、タイトル、本文。

**State:** `PUBLISHED` 対象だけ表示可能。存在しない、公開対象でない、公開停止済み等は公開本文を漏らさず `PG-XFN-002` 相当へ遷移する。取得障害はNot Foundと混同せずFailure表示にする。

**Navigation:** 一覧へ戻る、Event Homeへ戻る。

**Trace:** `FR-PUB-006`, `FR-PUB-013`, `BR-EVT-002`, `UF-PUB-001`, `INV-010-08`.

## 12. Entry Ticket Page

### 12.1 `PG-TKT-001` Entry Ticket Sales

- **Route:** `/entry`
- **Actor:** Guest / Authenticated User
- **Auth:** 閲覧・Cart追加は不要。購入手続きは `PG-CRT-001` でAuthenticated Userのみ
- **対応UF:** `UF-PUB-001`, `UF-CRT-001`, `UF-TKT-001`
- **Purpose:** Entry Ticketの購入判断、種別・数量選択、Cartへの追加を行う。

**Main Content / Fields**

- Ticket種別名
- 説明
- Server-sideで返された現在価格と通貨
- 販売期間
- 公開上の販売状態
- 販売可能数量に関する利用者向け情報（公開設定で提供される範囲）
- 1 AccountあたりPurchase Limitに関する案内
- 数量Selector
- 選択数量に基づく表示用合計金額。ただし購入時の権威値はServer-side再計算結果

**Canonical State / Condition別表示**

認証済み利用者の購入上限・購入可能数量は `API-PUR-ELG-001` の本人向け一括判定から取得する。CartとGoods／Karaokeの対象画面も同Operationを使用する。Guestは公開上限と選択数量だけを検証し、本人別上限の判定は認証後に行う。取得中・取得Failureを「上限未到達」と推測せず、再取得を提供する。判定は在庫確保ではなく、購入開始時に全条件を再検証する。

| 条件 | 利用者向け表示 | Cart追加Action |
|---|---|---|
| Sales Period開始前 | 販売開始前 + 設定済み開始日時 | Disabled |
| Sales Period内 + `ENABLED` + capacityあり | 販売中 | Guest・Authenticated UserともEnabled |
| Sales Period終了 | 販売終了 | Disabled |
| Sale Control `SUSPENDED` | 販売停止 | Disabled |
| capacity不足 | 売り切れ / 選択数量を確保不可 | Disabledまたは数量変更を要求 |
| Purchase Limit超過 | 購入上限により購入不可 | Disabled |
| 公開情報取得Failure | 状態を取得できない | Disabled |

**Primary Action**

- `Cartに追加`: 選択した種別・数量をBrowser側のCartへ追加する。GuestもAuthenticated Userも利用できる。
- `Cartを見る` → `PG-CRT-001`

**Cart追加の結果**

- Cart追加はBrowser側のCartへの追加であり、販売確保も購入成立も意味しない。成功時は「Cartに追加しました。購入はまだ確定していません」と示し、Cartを見る導線を提供する。追加結果は状態変化の通知として支援技術にも伝える（§25）。
- `FR-CRT-012` によるCart停止中は数量SelectorとCart追加を無効にし、認証処理中またはCart復旧が必要な状態を示す。Guestでも販売Pageの閲覧は継続できる。
- 購入可否・容量・Purchase Limitは、購入手続き（`PG-CRT-001`）でServer-sideが再検証する。本Pageの表示を購入保証として扱わない。
- 数量Selectorの入力検証（正の整数、案内された上限を超えない）は本Pageで行ってよいが、最終判定はServer-sideである。
- 購入手続きと、Allocation / Orderの作成、Checkout開始、その失敗表示は `PG-CRT-001` と `PG-XFN-001` が扱う。

**Success導線**

本Page自体は購入成功を確定表示しない。成功後は `PG-XFN-001` または `PG-MYP-004` からEntry Ticket / QRへ進む。

**Trace:** `FR-PUB-007`, `FR-PUB-010`, `FR-CRT-001`, `FR-CRT-003〜005`, `FR-TKT-001〜010`, `FR-TKT-025〜026`, `FR-XFN-001〜003`, `FR-XFN-016`, `FR-XFN-026〜027`, `BR-SAL-001〜007`, `BR-ORD-001〜004`, `BR-TKT-001〜004`, `DI-030-001`, `DI-030-004`, `DI-030-010〜012`, `UF-CRT-001`, `UF-TKT-001`, `INV-010-01`, `INV-010-08〜10`.

## 13. Karaoke Page

### 13.1 `PG-KRK-001` Karaoke Sales Guide

- **Route:** `/karaoke`
- **Actor:** Guest / Authenticated User
- **Auth:** 不要
- **対応UF:** `UF-PUB-001`, `UF-KRK-001`
- **Purpose:** Karaoke販売条件を説明し、対象日選択へ進める。

**Fields**

- Karaoke販売案内
- 価格と通貨
- Sales Period
- Sale Control由来の公開販売状態
- 利用単位
- 標準利用時間15分 + 整備時間5分で運用される旨。ただしCustomerが予約する利用時刻表示は利用時間を中心にする
- Purchase Limit案内
- 販売対象日一覧

**Actions**

- 対象日を選ぶ → `PG-KRK-002`

**State**

- 販売開始前 / 販売終了 / 販売停止を区別する。
- 販売停止でも既存Reservationが取消されたと表示しない。
- 対象日一覧の取得Failureを「対象日なし」と表示しない。

**Trace:** `FR-PUB-008`, `FR-PUB-010`, `FR-KRK-001〜007`, `BR-KRK-001〜003`, `BR-KRK-012`, `BR-XFN-001〜004`, `DI-030-005`, `UF-KRK-001`, `INV-010-04`.

### 13.2 `PG-KRK-002` Karaoke Day Schedule

- **Route:** `/karaoke/schedule/{date}`
- **Route parameter:** `{date}` は `Asia/Tokyo` の対象日を表すcalendar date。
- **Actor:** Guest / Authenticated User
- **Auth:** 不要
- **対応UF:** `UF-KRK-001`
- **Purpose:** 選択日の1時間単位空き状況と個別Slot候補を表示する。

**Main Content**

- 選択日
- 前後の販売対象日へのNavigation
- `usage_start` を基準とする1時間bucket
- 各bucketの総Slot数
- 各bucketの現在購入候補数
- 個別Slotの利用開始・終了時刻
- Slot state由来の購入可否

**1時間bucket表示**

- 例: `10:00 <= usage_start < 11:00` のSlotは10時台bucketへ属する。
- 同一Slotを複数bucketへ重複表示しない。
- `AVAILABLE` かつ現在販売可能なSlotのみ「選択可能」とする。
- `HELD`: 「現在確保中」等の利用者向け表示。購入不可。
- `SOLD`: 「販売済み」。購入不可。
- `SALES_STOPPED`: 「販売停止」。購入不可。

**Actions**

- Slot選択 → `PG-KRK-003`
- 対象日変更 → 同Pageの別 `{date}`
- 空き状況再読込 → 同Page、read retryのみ

**Loading / Empty / Error**

- Loading中に空き0件と表示しない。
- 正常取得してSlotが0件なら「この日に販売対象の枠はありません」。
- 取得Failureなら「空き状況を取得できません」。

**Trace:** `FR-KRK-002〜006`, `FR-XFN-026`, `BR-KRK-001〜005`, `BR-XFN-001〜004`, `DI-030-005`, `UF-KRK-001`, `INV-010-04`, `INV-010-10`.

### 13.3 `PG-KRK-003` Karaoke Slot Detail

- **Route:** `/karaoke/slots/{slot_ref}`
- **Actor:** Guest / Authenticated User
- **Auth:** 閲覧不要、購入開始は必要
- **対応UF:** `UF-PUB-002`, `UF-KRK-001`, `UF-KRK-002`
- **Purpose:** 具体的なKaraoke Slotを確認し、購入開始する。

**Fields**

- 対象日
- `usage_start` / `usage_end` に基づく利用時刻
- 価格・通貨
- Purchase Limit案内
- 現在のSlot state / Sales条件から導出した購入可否

**State / Action**

| Canonical状態 / 条件 | 表示 | Action |
|---|---|---|
| Slot `AVAILABLE` + Sales条件成立 | 予約購入可能 | Guest: Login、Authenticated: `購入手続きへ進む` |
| Slot `HELD` | 他の購入試行で確保中 | Disabled、空き状況へ戻る |
| Slot `SOLD` | 販売済み | Disabled |
| Slot `SALES_STOPPED` | 販売停止 | Disabled |
| Purchase Limit超過 | 購入上限到達 | Disabled |
| Sales Period外 / 全体停止 | 現在購入不可 | Disabled |

**Purchase start**

1. Guestなら認証へ遷移し、認証後に本Slotへ復帰する。遷移前のCart clearは `FR-CRT-012` に従い、clearが必要なCartをclearできない場合に限り遷移を止めて回復を示す。Cart停止中もSlot情報を表示し、Authenticated Userの購入開始を妨げない。
   - 別Tabの認証遷移中はGuest handoffを開始せず、Slot情報を表示したまま待機中と示す。認証処理の終了後に再試行できる。
2. Authenticated UserがActionするとServer-sideでSlot current stateとPurchase Limitを再検証する。
3. Hold取得中は「枠を確保しています」と表示する。
4. Hold競合で失敗した場合、「他の利用者が先に確保したため購入を開始できない」と表示し、`PG-KRK-002` へ戻るActionを出す。
5. Hold `ACTIVE` + Order `PREPARED` が成立後、外部Checkout開始へ進む。
6. Checkout開始失敗は `PG-XFN-001` で同一Order retry可能性を表示する。
7. Hold期限切れ後は同じHoldを再利用せず、「枠の確保期限が切れたため選び直してください」とし `PG-KRK-002` へ戻す。

Hold具体秒数、残り秒数の厳密な算出方法は本書で定義しない。期限表示を行う場合も権威判定はServer-side状態に従う。

**Trace:** `FR-KRK-007〜016`, `FR-XFN-001〜003`, `FR-XFN-014`, `FR-XFN-016`, `FR-XFN-026〜027`, `BR-SAL-001〜007`, `BR-ORD-001〜004`, `BR-KRK-003〜007`, `BR-KRK-010`, `DI-030-001`, `DI-030-005`, `DI-030-010〜012`, `UF-PUB-002`, `UF-KRK-002`, `INV-010-01`, `INV-010-04`, `INV-010-08〜10`.

## 14. Goods Page

### 14.1 `PG-GDS-001` Goods List

- **Route:** `/goods`
- **Actor:** Guest / Authenticated User
- **Auth:** 不要
- **対応UF:** `UF-PUB-001`, `UF-GDS-001`
- **Purpose:** 公開Goodsと購入判断情報を一覧表示する。

**Fields per Goods**

- 商品名称
- 公開説明の短縮表示
- 価格・通貨
- 公開販売状態
- 購入可能 / 不可の理由

**Actions:** Goods選択 → `PG-GDS-002`。

**State:** 販売期間外、販売停止、売り切れを区別する。取得Failureを商品0件と表示しない。

**Trace:** `FR-PUB-009〜010`, `FR-GDS-001〜002`, `BR-GDS-001`, `BR-SAL-003〜005`, `UF-PUB-001`, `UF-GDS-001`, `INV-010-09`.

### 14.2 `PG-GDS-002` Goods Detail / Cart追加

- **Route:** `/goods/{goods_ref}`
- **Actor:** Guest / Authenticated User
- **Auth:** 閲覧・Cart追加は不要。購入手続きは `PG-CRT-001` でAuthenticated Userのみ
- **対応UF:** `UF-CRT-001`, `UF-GDS-001`
- **Purpose:** Goods詳細、数量選択、Cartへの追加を行う。

**Fields**

- 商品名称
- 公開説明
- 価格・通貨
- Sales Period
- 公開販売状態
- 会場受け取り商品であること
- 数量Selector
- 表示用合計金額

配送先住所、配送業者、配送追跡Fieldを追加しない。

**State / Action**

| 条件 | 表示 | Cart追加Action |
|---|---|---|
| 販売中 + 在庫確保可能 | 購入可能 | Guest・Authenticated UserともEnabled |
| Sales Period外 | 販売期間外 | Disabled |
| Sale Control `SUSPENDED` | 販売停止 | Disabled |
| 在庫0 / 選択数量不足 | 売り切れ / 在庫不足 | Disabledまたは数量変更 |
| 取得Failure | 購入可否を確認できない | Disabled |

**Primary Action**

- `Cartに追加`: 選択した数量をBrowser側のCartへ追加する。GuestもAuthenticated Userも利用できる。
- `Cartを見る` → `PG-CRT-001`

**Cart追加の結果**

- Cart追加はBrowser側のCartへの追加であり、在庫確保も購入成立も意味しない。成功時は「Cartに追加しました。購入はまだ確定していません」と示し、Cartを見る導線を提供する。追加結果は支援技術にも伝える（§25）。
- `FR-CRT-012` によるCart停止中は数量SelectorとCart追加を無効にし、認証処理中またはCart復旧が必要な状態を示す。GuestでもGoods詳細の閲覧は継続できる。
- 販売条件とInventoryは、購入手続き（`PG-CRT-001`）でServer-sideが再検証する。Inventory競合でAllocationを取得できない場合の表示は `PG-CRT-001` が扱う。
- `PENDING_PAYMENT` Goods Order Itemを受け取り可能と表示しない。

**Trace:** `FR-GDS-001〜008`, `FR-GDS-011`, `FR-GDS-016〜017`, `FR-CRT-001`, `FR-CRT-003〜005`, `FR-XFN-001〜003`, `FR-XFN-016`, `FR-XFN-026〜027`, `BR-SAL-001〜008`, `BR-ORD-001〜004`, `BR-GDS-001〜006`, `BR-GDS-009`, `DI-030-001`, `DI-030-006`, `DI-030-010〜012`, `UF-GDS-001`, `INV-010-01`, `INV-010-08〜10`.

## 14A. Cart Page

### 14A.1 `PG-CRT-001` Cart

- **Route:** `/cart`
- **Actor:** Guest / Authenticated User
- **Auth:** Cartの閲覧・編集は不要。購入手続きはAuthenticated Userのみ
- **対応UF:** `UF-CRT-001`, `UF-PUB-002`, `UF-TKT-001`, `UF-GDS-001`
- **Purpose:** Browser側に保持したEntry TicketとGoodsの内容を確認・編集し、1回の支払いへ購入手続きを開始する。

**Fields per Cart Item**

- 種別（Entry Ticket / Goods）
- 名称
- Server-sideで取得した現在の単価と通貨
- 数量Selector
- 明細小計（表示用）
- 現在の販売状態と購入不可理由
- 削除Action

**Summary**

- 表示用の合計金額。「購入時の金額はServer-sideで再計算される」ことを示す。
- Entry TicketとGoodsは1回の支払いにまとめられること。

**Karaoke案内**

Karaokeはカートに入れられず、Slotごとに別の購入・別の支払いになることを示し、`PG-KRK-001` への導線を提供する。Karaoke SlotをCartへ追加するActionを提供しない。

**Cart Itemの購入不可理由**

| 条件 | 表示 | Itemの扱い |
|---|---|---|
| Sales Period開始前 | 販売開始前 | 購入不可 |
| Sales Period終了 | 販売終了 | 購入不可 |
| Sale Control `SUSPENDED` | 販売停止 | 購入不可 |
| capacity / 在庫0 | 売り切れ | 購入不可 |
| 選択数量を確保できない | 数量不足。数量変更を促す | 購入不可 |
| Purchase Limit超過 | 購入上限により購入不可 | 購入不可 |
| 現在状態の取得Failure | 状態を確認できない | 購入不可。購入可能と表示しない |

**Actions**

- 数量変更: 同Page内で行う。Business effectを作らない。数量の下限は1とし、数量を0にする代わりに削除Actionを使う。
- 削除: Cart ItemをCartから除く。Business effectを作らない。
- `購入手続きへ進む`
  - Enabled条件: Cartが1件以上で、全Itemが購入可能と表示されている。購入不可Itemがある間はDisabledとし、理由と削除または数量変更の案内を周辺Textで示す。
  - Guest: `PG-AUTH-003` へ。Continuation Intentとして `PG-CRT-001` へ戻す。Cartの保持・clearは `FR-CRT-012` に従う。期限切れSessionのCartをclearできない場合はLoginへ遷移せず、下記の停止状態を表示する。
  - Authenticated User: Server-sideで全Itemを再検証し、全Itemが成立した場合のみAllocation確保とOrder `PREPARED` の作成を行う（`BR-ORD-014`）。
- 商品へ戻る → `PG-TKT-001` / `PG-GDS-001`

**State**

- Loading: 各Itemの現在状態を取得中であることを示す。確定値に見える金額を仮表示しない。
- Empty: Cartが0件のときだけ「カートは空です」と表示し、`PG-TKT-001` / `PG-GDS-001` への導線を提供する。現在状態の取得Failureを空のCartとして表示しない。
- Failure: 現在状態を取得できないことを示し、Itemを購入可能と表示せず、再取得を提供する。
- Cartまたは由来metadataを安全に更新・clearできない場合: `FR-CRT-012` に従い、Cart内容・件数・編集・購入を停止する。「カートを消去して再試行」を提供し、Cartのclearとmetadataの更新が成功した後だけ利用を再開する。失敗時は停止状態を維持し、成立済みの認証結果は変更しない。
- 認証処理中: Cart内容・件数・編集・購入を一時停止し、待機中であることを示す。認証処理の完了後にCartを再評価し、障害がなければ利用を再開する。
- Browser storage取得不可: Cartの内容・件数・編集・購入を停止し、空のCartとして表示しない。認証への遷移とCartを使わない機能は妨げない。明示的な再試行に失敗した場合はstorageの取得またはclearに失敗した理由を示し、停止を維持する。

**Purchase start result**

Cart購入開始は `API-PUR-CART-001` を使用する。既存の単品購入APIは互換Operationとして存続するが、Cart画面からItemごとに分割呼出しして複数Orderを作ってはならない。

- 成功してOrder `PREPARED` が作成された場合、当該OrderのItemをCartから除去し、`PG-XFN-001` へ遷移するか、そのOrderに対応するCheckout開始へ進む。外部Checkoutへ移る直前は「支払い画面を準備中」であり、購入成功表示をしない。
- 一部のItemが成立しない場合（販売終了、停止、売り切れ、数量不足、Purchase Limit超過、Allocation競合）: Orderは作成されていないこと、「購入は開始されていません」、成立しなかったItemと理由を示す。購入開始時の確保競合は `SOLD_OUT` または `INSUFFICIENT_QUANTITY` として示す（`SPEC-110` `API-PUR-ELG-001` の理由集合）。Cart内容を保持し、数量変更・削除を可能にする。
- Cartの内容を1回の購入にまとめられない場合（`SPEC-110` `API-PUR-CART-001` の `422 DOMAIN_RULE_VIOLATION`。Orderの合計金額が1回の支払いの上限を超える場合（`SPEC-030` `BR-SAL-011`、`SPEC-110` §28）と、Cartに別のEventの商品が含まれる場合（`SPEC-030` `BR-ORD-021`、`API-PUR-CART-001` のEvent）。どちらも `details: null` で、画面は区別できない）: Orderは作成されていないこと、「購入は開始されていません」、Cartの内容を1回の購入にまとめられないこと（合計金額が1回の支払いの上限を超える、または別のEventの商品が含まれる）を示す。Cart内容を保持し、数量変更・削除を可能にする。数量やItemを自動で減らしたり、複数の支払いに分けて自動再送したりしない（`UCR-030-006`、`UCR-030-007`）。
- Checkout開始前のOrder作成Failure: 外部Checkoutへ進めない。Cart内容を保持する。
- Checkout開始失敗かつOrder `PREPARED` が存在: `PG-XFN-001` で同一Order retryを提供する。
- Action実行中: Buttonを処理中状態にし、「購入条件を確認しています」「購入試行を作成しています」等、未確定表示を行う。reload / double clickで複数Orderが無条件に作られない前提でUIも重複送信を抑止する。

**Cartの保持**

- CartはBrowserに保持され、Accountに紐づかない。Browserのデータ消去等で失われ得るが、作成済みのOrder・Allocation・権利には影響しない。
- Cartには参照と数量だけを保持し、価格・在庫・販売可否・Owner・個人情報・Secretを保持しない（`FR-CRT-003`）。

**Security Boundary:** Cartの内容と表示金額は権威値ではない。購入手続きの認可・再検証・金額決定はServer-sideで行う。

**Trace:** `FR-CRT-001〜012`, `FR-PUB-012`, `FR-XFN-001〜003`, `FR-XFN-016`, `FR-XFN-026〜027`, `BR-SAL-001〜007`, `BR-ORD-001〜004`, `BR-ORD-013〜020`, `DI-030-001`, `DI-030-004`, `DI-030-006`, `DI-030-011〜013`, `UF-CRT-001`, `UF-PUB-002`, `INV-010-01`, `INV-010-07`, `INV-010-09〜10`.

## 15. Authentication Page

### 15.0 認証方式共通仕様

`PG-AUTH-001` と `PG-AUTH-003` はEmail+Password、Google、Email OTP、Magic Linkの4方式を共通提供する。全方式で初回登録を許可し、方式切替でContinuation Intentを失わない。GitHub/Discord等は表示しない。方式成功表示だけで業務認可済みとはしない。認証EmailはNeon標準TemplateをZeptoMail SMTPで配送し、独自本文Webhookを用いない。メール受信者・到達状況は画面上の本人性・認可根拠ではない。

- Email+Password: EmailとPasswordを入力。既存Password制約12〜128文字を維持し、登録では確認入力も求める。
- Google: Google認証開始Button。取消・閉じるはGuestのまま同画面へ戻し、別方式を選べる。
- Email OTP: Email入力、送信後のOTP入力、明示的再送を提供する。期限切れ・誤入力・attempt上限では未認証のまま説明し、Neonが許す場合だけ再送/再開始する。Neon適用期限とattempt上限はProduction gateで検証記録する。
- Magic Link: Email入力と送信状態を示す。Linkは5分有効。期限切れ・無効・不達は未認証とし再送または別方式を選べる。別端末でLinkを開いても元画面は自動認証済みとせず、Neonが同一Browser Sessionを成立させた確認前はGuestのままとする。
- GoogleとMagic Linkは `FR-CRT-012` の外部完了認証である。Guestでない利用者（Email未確認のSessionを持つ利用者を含む）にはGoogleとMagic Linkの開始を無効として示し、別のAccountで利用するにはLogoutが必要であることを示す。Guestでない利用者のSession中にEmail+PasswordまたはEmail OTPによるLoginが成立した場合、Cartの扱いは `FR-CRT-012` の有効Session中の再Loginに従う。
- GoogleとMagic Linkの結果は、外部完了認証の戻りで表示された `PG-AUTH-001` または `PG-AUTH-003`（開始した画面と同じPage）で受ける。外部完了認証を開始した元の画面（Magic Linkの送信状態を表示している画面を含む）、外部完了認証の戻りの遷移が起きていない他のTab、および再読込またはBrowserの履歴の移動で再表示された画面は結果を受けず、Sessionを確認しても `FR-CRT-012` の外部完了認証の規則による判定を行わない。外部完了認証の戻りで表示された画面で外部完了認証によって成立したSessionを確認した後は、`SPEC-060` §13 の順序に従い、Email未確認なら `PG-AUTH-002` へ、確認済みならContinuation Intentの復帰先へ、Continuation Intentがなければ `PG-MYP-001` へ進む。§15.3 Success / Navigation Out は、この順序のうちEmail確認済みの場合に当たる。`PG-AUTH-001` で結果を受けた場合もこの順序で進み、§15.1 Success の遷移先（`PG-AUTH-002`、Continuation Intentの安全な復帰先）はこの順序の中で適用する。外部完了認証の戻りで表示された画面でSessionを確認できない場合は、認証の状態を変えずに（Guestの場合はGuestのまま）認証未成立として同画面に留まる。取消・失敗・期限切れは外部完了認証の戻りで表示された画面で認証未成立として示し、再試行と別方式の選択を可能にする。結果を受けた時点のCartの保持・clearと外部完了認証の結果待ち記録の扱いは `FR-CRT-012` の外部完了認証の規則に従う。新しいPage IDを追加しない。
- 送信先の表示や送信済み表示を本人確認の証拠にしない。送信結果の文言からアカウントの存在を明かさない。

方式間連携はNeonが本人性と確認済みEmailを保証する場合に限る。Email文字列一致だけで別Auth IDへ連携したり、既存Order等の履歴を移転・統合したりしない。採用する認証中継、Google方式連携、Cookie / Session連携を検証済みとはみなさず、Safariを含む全方式の実動作確認をProduction公開の必須条件とする。

### 15.1 `PG-AUTH-001` Account Registration

- **Route:** `/account/register`
- **Actor:** Guest
- **Auth:** 不要
- **対応UF:** `UF-AUTH-001`, `UF-PUB-002`
- **Purpose:** Neon Authを利用するAccount登録を開始する。

**Fields / Methods**

- Email address
- Password
- Password確認入力
- 認証方式選択（Email+Password、Google、Email OTP、Magic Link）

Passwordの具体Policy、Credential処理、Session構築は `SPEC-060` が定義する。本PageはPasswordをBusiness Databaseへ保存しない。

**Actions**

- Account登録
- 選択方式による登録開始（全方式で初回登録可能）
- Loginへ → `PG-AUTH-003`
- Continuation Intentがある場合は「認証後に元の操作へ戻る」旨を表示

**Success**

- Email確認が必要: `PG-AUTH-002` へ。
- 認証基盤上で利用可能状態まで成立し、上流Rule上許可される場合: Continuation Intentの安全な復帰先へ。

**Failure**

- 入力validation errorは対象Fieldと関連付ける。
- Auth Service rejectionはAccount登録未成立として表示する。
- Auth Service一時障害は「登録を完了できない」とし、購入等を認証済みとして進めない。
- Cart認証遷移中は登録を開始せず、少し待ってから再試行する案内を示す。
- Cart復旧が必要な場合は、Cartの内容がclearされることを明示した復旧操作を示す。clear成功後に利用者が登録を再試行できるようにし、復旧失敗時は理由を示して登録を開始しない。
- Browser storage取得不可はCart機能だけを停止し、登録への遷移を妨げない。明示的な再試行の失敗理由を表示する。

**Trace:** `FR-AUTH-001〜003`, `FR-AUTH-008〜009`, `FR-EML-001`, `BR-USR-001`, `DI-030-010`, `UF-AUTH-001`, `UF-AUTH-007`, `INV-010-08`.

### 15.2 `PG-AUTH-002` Email Verification

- **Route:** `/account/email-verification`
- **Actor:** Account登録済みUser
- **Auth:** Email確認Flowの状態による
- **対応UF:** `UF-AUTH-002`
- **Purpose:** Email確認待ち、確認成功、確認失敗を区別する。

**Screen States**

- Confirmation required: 確認Emailの操作が必要であることを表示。
- Verifying: 認証基盤の確認処理中。
- Verified: 確認成功。LoginまたはContinuation先へ。
- Invalid / Expired verification: 確認未成立。確認済みと表示しない。
- Auth Service unavailable: 確認結果を確定できない。再試行可能な障害として表示。

確認失敗を理由に既存Business Profileや確定済み購入を削除したと表示してはならない。

**Trace:** `FR-AUTH-002〜003`, `FR-EML-001`, `BR-USR-001`, `UF-AUTH-002`, `UF-AUTH-007`, `INV-010-08`.

### 15.3 `PG-AUTH-003` Login

- **Route:** `/account/login`
- **Actor:** Guest / 登録済みUser
- **Auth:** 不要
- **対応UF:** `UF-AUTH-003`, `UF-PUB-002`, `UF-AUTH-007`
- **Purpose:** Loginし、必要に応じて認証前の利用目的へ復帰する。

**Fields / Methods:** Email+PasswordのEmail/Password入力に加え、Google、Email OTP、Magic Linkを選べる。

**Actions**

- Login
- 選択方式でLogin。Google取消、OTP誤入力・期限切れ、Link期限切れ・別端末利用失敗は認証未成立として画面に留まり、再選択・再試行を許す。
- Password reset → `PG-AUTH-004`
- Account登録 → `PG-AUTH-001`
- 認証を中止して元の公開Pageへ戻る

**Authentication-required variant**

Continuation Intentがある場合、Page上部に「この操作にはLoginが必要」と対象目的を安全な一般名称で示す。対象の価格・在庫・Slot確保を認証前のまま保証しない。

**Failure**

- Credential failure: Login未成立。Business operationへ進めない。
- Auth Service unavailable: 未検証UserをAuthenticated Userとして扱わない。
- Cart認証遷移中: Auth操作を開始せず、「認証処理中です。少し待ってからもう一度お試しください」と表示し、再試行可能にする。
- Cart復旧が必要: Cartの内容がclearされることを明示した復旧操作を表示する。clear成功後に利用者がLoginを再試行できるようにする。復旧失敗時は理由を示し、Loginを開始しない。
- Browser storage取得不可: Cart機能だけを停止し、Login自体は妨げない。明示的な再試行の失敗理由を表示する。
- 失敗時にCredentialのどの要素が一致したかを不必要に開示しない。

**Success / Navigation Out**

- Continuation Intentあり: 現在状態を再取得した元の論理Pageへ。
- なし: `PG-MYP-001`。

**Trace:** `FR-AUTH-004〜005`, `FR-AUTH-009`, `FR-AUTH-014`, `FR-PUB-012`, `FR-XFN-001〜003`, `BR-USR-001`, `DI-030-010`, `UF-AUTH-003`, `UF-PUB-002`, `UF-AUTH-007`, `INV-010-08`.

### 15.4 `PG-AUTH-004` Password Reset Request

- **Route:** `/account/password-reset`
- **Actor:** Guest / Login不能User
- **Auth:** 不要
- **対応UF:** `UF-AUTH-005`, `UF-AUTH-007`
- **Purpose:** Neon AuthのPassword resetを開始する。

**Fields:** Email address。

**Action:** Password resetを要求。

**Success:** 認証基盤が要求を受理したことを示す。Account存在の不必要な露呈を避ける具体文言は `SPEC-060` / `SPEC-140` と整合させる。

**Failure:** Auth Service障害時はreset未完了を示す。Business Databaseへ代替Credentialを保存しない。

**Trace:** `FR-AUTH-007〜009`, `FR-EML-001`, `BR-USR-001`, `UF-AUTH-005`, `UF-AUTH-007`, `INV-010-08`.

### 15.5 `PG-AUTH-005` Password Reset Completion

- **Route:** `/account/password-reset/complete`
- **Actor:** 正規Password reset Flow中User
- **Auth:** 認証基盤のreset contextを必要とする
- **対応UF:** `UF-AUTH-005`
- **Purpose:** Passwordを更新し、通常Loginへ復帰する。

**Fields:** New Password、Password確認入力。

**State:** valid reset context / invalid or expired context / submitting / success / service failure。

**Success:** `PG-AUTH-003` へ。Password resetは既存Order / Ticket / Reservation / GoodsのOwnerを変更しない。

**Trace:** `FR-AUTH-007〜009`, `FR-EML-001`, `BR-USR-001`, `BR-USR-006`, `DI-030-010`, `UF-AUTH-005`, `INV-010-08`.

### 15.6 Logout UI

Logoutは専用Pageを持たない。Authenticated UserのAccount menuから実行する。

- Action実行後、認証SessionがLogoutされた結果を受けたら `PG-PUB-001` へ遷移する。
- Neon Provider Sessionを終了し、HttpOnly Session Cookieを破棄する。SPAは画面JWTと保護Dataを消去する。API JWTは `authClient.token()` で発行し最長15分、メモリーだけに保持する。Logout後に発行済みJWTが最大15分残存し得ることを許容する。
- Logout後、Browser側のCartはclearされる。`PG-CRT-001` を開いた場合はEmpty状態を表示する（`FR-CRT-012`）。
- 既存Order、Ticket、Reservation、Goods購入を削除・取消したように表示しない。
- Logout後にBrowser back等で保護Pageへ戻ろうとした場合は、保護Dataを再表示せずLoginへ遷移する。

Trace: `FR-AUTH-006`, `UF-AUTH-004`, `INV-010-01`, `INV-010-08`.

## 16. Purchase Status Page

### 16.1 `PG-XFN-001` Purchase Status

- **Route:** `/purchase/orders/{order_ref}`
- **Actor:** Authenticated User / Customer
- **Auth:** 必要
- **対応UF:** `UF-TKT-001`, `UF-KRK-002`, `UF-GDS-001`, `UF-XFN-001`, `UF-XFN-003`, `UF-XFN-004`
- **Purpose:** 外部Checkoutへ進む前の既存Order、Browser Return後、Mypageからの再確認を同一Order単位で表示し、Browser ReturnとBusiness Confirmationを分離する。
- **Entry Condition:** Server-side Ownership検証を通過した既存Orderがあること。

### 16.2 Main Fields

- Order purpose: Entry / Karaoke / Goods / Entry + Goods（複合）
- 購入対象の表示名と数量またはSlot日時
- Server-side価格Snapshotに基づく合計金額・通貨
- Canonical Order State
- Order作成時刻
- 現在の利用者向けOutcome
- 確定済みの場合のみ、対応権利への導線
- 利用可能な場合のみReceipt情報への導線
- `API-ORD-003.notification_summary` に基づく通知失敗・遅延の非阻害Banner（内部Notification stateは直接取得しない）

内部Stripe Event名、Webhook ID、内部DB IDを一般利用者向け主要Fieldとして表示しない。

### 16.3 Browser Return

外部Checkoutの成功側・取消側いずれのBrowser Returnでも、最初に同じOrderのBusiness Database stateを取得する。Browser Returnの種類だけで以下を断定してはならない。

- 「支払い完了」
- 「Ticket発行済み」
- 「Reservation確定」
- 「Goods受け取り可能」

### 16.4 Order State別UI

| Canonical Order State | 利用者向けPrimary Label | 表示要件 | Primary / Recovery Action |
|---|---|---|---|
| `PREPARED` | 支払い手続き未開始 / 準備済み | Orderは記録済み、購入確定ではない | 必要Allocation / Holdが有効な場合のみ「支払い画面を開く / 再試行」。無効なら新規購入へ |
| `AWAITING_PAYMENT` | 支払い結果を確認中 | Ticket / Reservation / `FULFILLABLE` を表示しない | 「状態を再確認」。新Orderを作らない |
| `CONFIRMED` | 購入確定 | Purposeごとの確定権利、Order詳細、Receipt導線 | 「購入内容を見る」「Ticket / Reservation / Goodsを見る」 |
| `PAYMENT_FAILED` | 支払い不成立 | 有効権利なし | 「もう一度購入する」= 新Orderを開始 |
| `CANCELED` | 購入手続き取消済み | 有効権利なし | 「もう一度購入する」= 新Order |
| `EXPIRED` | 購入手続き失効 | 有効権利なし | 「もう一度購入する」。Karaokeは新Slot / Hold取得から |
| `REVIEW_REQUIRED` | 購入状態を確認中 | 通常成功と表示しない。未確定権利を有効表示しない | 「状態を再確認」。新権利生成につながるretryを出さない |

Entry Ticket、Goods、またはその複合Orderの `PAYMENT_FAILED` / `CANCELED` / `EXPIRED` における「もう一度購入する」は、Orderに含まれていたItemの参照と数量をCartへ再投入して `PG-CRT-001` へ遷移する。再投入は新Orderを作らず、価格・販売状態・在庫は現在状態で表示し直す。Karaokeの「もう一度購入する」は新Slot / Hold取得（Slot選択）から開始する。

Entry Ticket / Goodsの「もう一度購入する」は、`FR-CRT-012` によるCartの認証処理中または停止中は無効にする。認証処理中は待機状態を示し、停止中は `PG-CRT-001` と同じCart復旧を提供する。Karaokeの再購入はCartの状態に影響されない。

### 16.5 Domain-specific `CONFIRMED` content

**Entry**

- Order `CONFIRMED`
- 購入数量分のEntry TicketへのLink
- Entry QRは各Ticket detailから表示

**Karaoke**

- Order `CONFIRMED`
- Reservation `CONFIRMED`
- Reservation日時
- Karaoke TicketへのLink

**Goods**

- Order `CONFIRMED`
- Goods Order Item `FULFILLABLE` または後続の `CANCELED`
- Goods Handoff state
- 会場受け取り導線

**Entry + Goods（複合）**

- Order `CONFIRMED`
- Entry Ticket（購入数量分）へのLinkと、Goods Order Item（`FULFILLABLE`）およびGoods Handoff stateを同じ画面で区別して表示する。
- Entry TicketとGoodsの両方が成立している場合だけ表示する。一部のItemだけを有効権利として表示しない（`BR-ORD-015`）。`CONFIRMED` 以外では、どのItemも有効権利として表示しない。

### 16.6 Checkout開始失敗

Orderが `PREPARED` のままでCheckout開始だけが失敗した場合:

- 「支払い画面を開始できませんでした。購入は確定していません」と表示する。
- 同一Order retry可能性がある場合だけ「支払い開始を再試行」。
- retry前にAllocation / Holdが無効になった場合、同じOrderを支払待ちへ進めず、Terminal outcomeまたは新規購入案内へ切り替える。

### 16.7 Email failure

Order `CONFIRMED` かつ `notification_summary.status = ATTENTION_REQUIRED` の場合（射影のCanonical Ownerは `SPEC-120`）:

- Success表示を維持する。
- 「購入は確定済みです。確認Emailの送信に失敗または遅延しています。購入内容はこの画面とMypageで確認できます」と非阻害通知する。
- 購入やTicket / Reservation / Goodsを取消表示しない。
- UserにBusiness Transactionの再実行Buttonを出さない。

`PENDING` は送信待ち、`SENT` はProvider受付済みを意味し、受信箱への配送成功と断言しない。`NONE` は有効な対象確認通知なし（未作成または正規suppression）であり送信成功ではない。サマリー取得障害（field=null）は通知状態不明として扱い、Order／権利の取得成功を失敗に変えない。CONFIRMEDで期待する通知が欠落している場合のATTENTION_REQUIREDも購入取消を意味しない。

### 16.8 Ownership failure

他者の `{order_ref}` を指定した場合、Order内容・State・購入者・存在有無の詳細を表示せず `PG-XFN-003` 相当へ遷移する。

**Trace:** `FR-TKT-010〜023`, `FR-KRK-015〜027`, `FR-GDS-007〜015`, `FR-CRT-007〜011`, `FR-MYP-007〜010`, `FR-EML-002〜011`, `FR-XFN-009〜013`, `FR-XFN-017`, `FR-XFN-019〜021`, `FR-XFN-027〜029`, `FR-XFN-032`, `BR-ORD-001〜012`, `BR-TKT-005〜010`, `BR-KRK-007〜024`, `BR-GDS-004〜013`, `BR-NTF-001〜006`, `DI-030-001〜003`, `DI-030-007〜012`, `UF-XFN-001〜004`, `INV-010-01〜10` のうち当該Purposeに適用されるもの。

## 17. Mypage共通仕様

### 17.1 Authentication / Ownership

全 `PG-MYP-*` はAuthenticated Userのみが利用できる。

- Requestごとに認証IdentityをServer-sideで検証する。
- 認証IdentityからBusiness Profileを一意に解決する。
- 本人がOwner / CustomerであるDataだけを取得・表示する。
- Route上のReferenceを知っていることをAuthorization根拠にしない。
- Owner不一致時は他者Dataを一部でも描画してからErrorへ切り替えてはならない。

### 17.2 Mypage Navigation

Mypage内のLocal Navigationは以下を提供する。

- Overview
- Profile
- Orders
- Entry Tickets
- Karaoke
- Goods

Desktopでは常設Navigation、Mobileでは折りたたみ可能なNavigationを使用してよいが、機能到達性を失わせない。

## 18. Mypage Page仕様

### 18.1 `PG-MYP-001` Mypage Overview

- **Route:** `/mypage`
- **Actor:** Authenticated User / Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`
- **Purpose:** 本人の最新Business stateへ短距離で到達できるDashboardを提供する。

**Sections**

- Account / Profile summary
- 未確定Order summary: `PREPARED`, `AWAITING_PAYMENT`, `REVIEW_REQUIRED`
- 最新Order
- Entry Ticket summary
- Upcoming / current Karaoke Reservation summary
- Goods Handoff `PENDING` summary

**State**

- 個別Sectionは0件Emptyを許可する。
- 一部Section取得失敗を全Dataが存在しない状態として表示しない。
- Email未達でもBusiness Database上の確定Dataを表示する。

**Actions:** 各詳細一覧へ。

**Trace:** `FR-MYP-001〜011`, `FR-EML-011`, `FR-XFN-017`, `BR-USR-001〜006`, `BR-NTF-006`, `DI-030-010`, `UF-MYP-001`, `INV-010-01`, `INV-010-08`.

### 18.2 `PG-MYP-002` Business Profile

- **Route:** `/mypage/profile`
- **Actor:** Authenticated User
- **Auth:** 必要
- **対応UF:** `UF-AUTH-006`, `UF-MYP-001`, `UF-MYP-002`
- **Purpose:** 本人のBusiness ProfileとAccount識別情報を参照し、UI上更新可能なProfile項目を編集する。

**Fields**

- Account email: Neon Auth Identityに由来する本人確認用表示。Business ProfileのPassword Credentialとして保持しない。
- Display name: Business Profile上の任意の本人向け表示名。`SPEC-030` §9.2に従いtrim後最大80 Unicode code points、空欄は未設定として保存する。未設定表示は「未設定」とし、メール等を代用しない。
- Profile update status: 未保存 / 保存中 / 保存成功 / validation failure。

本書はPassword変更をBusiness Profile編集として扱わない。Password reset / Credential変更はAuthentication領域へ委譲する。

**Actions**

- Display nameを保存
- `API-AUTH-002/004` で参照・更新し、80文字境界と不正制御文字を検証する。未設定でも登録・購入を妨げない。長さの権威検証はAPIとする。
- Password reset導線が必要な場合は `PG-AUTH-004` へ

**Failure**

- Business Profileを一意に解決できない場合、別Profileへfallbackしない。
- Owner不一致対象をRouteや入力で指定するUIを提供しない。

**Trace:** `FR-AUTH-010〜012`, `FR-MYP-011〜012`, `FR-XFN-002〜003`, `FR-XFN-017`, `BR-USR-001`, `BR-USR-006`, `DI-030-010`, `UF-AUTH-006`, `UF-MYP-002`, `INV-010-08`.

### 18.3 `PG-MYP-003` Order List

- **Route:** `/mypage/orders`
- **Actor:** Authenticated User
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`
- **Purpose:** 本人Order履歴を状態とPurposeが分かる形で一覧表示する。

**Fields per Order**

- Order purpose
- 購入対象要約
- 作成日時
- 合計金額・通貨
- Canonical Order Stateと利用者向けLabel

**State**

すべてのOrder stateを一覧で区別可能にする: `PREPARED`, `AWAITING_PAYMENT`, `CONFIRMED`, `PAYMENT_FAILED`, `CANCELED`, `EXPIRED`, `REVIEW_REQUIRED`。

**Action:** Order選択 → `PG-MYP-004`。

**Trace:** `FR-MYP-007〜008`, `FR-XFN-028〜029`, `BR-ORD-004`, `DI-030-010`, `UF-MYP-001`, `INV-010-01`, `INV-010-08`.

### 18.4 `PG-MYP-004` Order Detail

- **Route:** `/mypage/orders/{order_ref}`
- **Actor:** Authenticated User / Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-MYP-002`, `UF-XFN-001`, `UF-XFN-002`, `UF-XFN-003`
- **Purpose:** 自己所有Orderの購入対象、State、購入後権利、Receipt導線を確認する。

**Fields**

- Purpose
- 購入対象明細（複合Orderでは、Entry TicketとGoodsの明細を区別して表示する）
- 数量またはKaraoke予約対象Slot
- 購入時価格Snapshotに基づく金額
- Order State
- 作成日時
- `CONFIRMED` 時の関連Ticket / Reservation / Goods item
- Receipt情報への導線（利用可能な場合）
- Notification failureの非阻害表示（該当する場合）

**State / Actions**

`PG-XFN-001` と同じOrder State意味を使用する。`AWAITING_PAYMENT` と `REVIEW_REQUIRED` には「状態を再確認」を提供し、新Orderを自動作成しない。Terminal failure後の「もう一度購入する」はPurposeの販売Pageへ戻り、新Business Attemptを開始する。

**Ownership:** Owner不一致はOrder情報を表示せず `PG-XFN-003` 相当。

**Trace:** `FR-TKT-021〜023`, `FR-MYP-002`, `FR-MYP-007〜010`, `FR-MYP-012`, `FR-EML-011`, `FR-XFN-017`, `BR-USR-003〜006`, `BR-ORD-004〜012`, `BR-NTF-003〜006`, `DI-030-002`, `DI-030-008〜010`, `DI-030-012`, `UF-MYP-001〜002`, `UF-XFN-001〜003`, `INV-010-01〜03`, `INV-010-06〜08`, `INV-010-10`.

### 18.5 `PG-MYP-005` Entry Ticket List

- **Route:** `/mypage/entry-tickets`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`
- **Purpose:** 本人Entry Ticketを現在State付きで一覧表示する。

**Fields per Ticket**

- Ticket種別名
- Ticket State: `VALID` / `USED` / `CANCELED` / `EXPIRED`
- 対応OrderへのLink

**Action:** Ticket選択 → `PG-MYP-006`。

**Empty:** 正常取得0件なら「Entry Ticketはありません」。

**Trace:** `FR-TKT-019〜023`, `FR-MYP-003〜004`, `BR-TKT-007〜010`, `BR-USR-004〜006`, `DI-030-010`, `UF-MYP-001`, `INV-010-05`, `INV-010-08`.

### 18.6 `PG-MYP-006` Entry Ticket Detail

- **Route:** `/mypage/entry-tickets/{ticket_ref}`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-MYP-002`, `UF-CHK-001`
- **Purpose:** 1枚のEntry Ticketの現在有効性と利用状態を表示する。

**Fields**

- Ticket種別
- Ticket State
- 対応Order Link
- 受付に使用できるかどうか

**State / Action**

| Ticket State | 表示 | QR Action |
|---|---|---|
| `VALID`（`SPEC-110` `API-TKT-002` の `check_in` が `null`） | 入場受付に利用可能 | `PG-MYP-007` へEnabled |
| `VALID` で `check_in` がある（`SPEC-080` §43 の不整合） | 入場受付に利用可能と表示しない | QRを受付可能として見せない（`PG-MYP-007` へのActionを無効にする） |
| `USED` | 使用済み | QRを通常受付用として開かない |
| `CANCELED` | 取消済み | QRを受付可能として見せない |
| `EXPIRED` | 失効済み | QRを受付可能として見せない |

未確定Orderから本Pageへ有効Ticketを生成・表示しない。

「受付に使用できるかどうか」は、`API-TKT-002` の `state` と `check_in` から表示し、`state` が `VALID` で `check_in` が `null` の場合だけ使用可能とする。`VALID` でCheck-inがあるTicketは、Check-inが成立しない（`SPEC-080` `TQR-REC-006`）ため、使用可能と表示しない（`SPEC-110` `UCR-110-034`）。

**Trace:** `FR-TKT-019〜024`, `FR-MYP-003〜004`, `FR-XFN-030〜031`, `BR-TKT-007〜010`, `BR-CHK-002`, `DI-030-007`, `DI-030-010`, `UF-MYP-001`, `UF-CHK-001`, `INV-010-05`, `INV-010-08`.

### 18.7 `PG-MYP-007` Entry QR

- **Route:** `/mypage/entry-tickets/{ticket_ref}/qr`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-CHK-001`
- **Purpose:** 会場Entry受付で提示するQRとTicket stateを明確に表示する。

**Required UI**

- 「Entry Ticket / 入場受付用」であることをPage titleとQR近傍に明示
- Ticket State
- QR表示領域
- 画面Brightnessを利用者が調整しやすい十分な余白・サイズ
- Ticket detailへ戻るAction

**State**

- `VALID`（`SPEC-110` `API-TKT-002` の `check_in` が `null`）: QRを受付提示用として表示。
- `VALID` で `check_in` がある（`SPEC-080` §43 の不整合）: QRを表示せず、受付に使用できる表示もしない（`API-TKT-003` は `409 CONSISTENCY_REVIEW_REQUIRED` を返す。§18.6 と同じ）。
- `USED`: QRを通常受付可能として強調表示せず、「使用済み」を主表示。
- `CANCELED`: QRを受付可能な表示として出さず、「取消済み」。
- `EXPIRED`: QRを受付可能な表示として出さず、「失効済み」。
- `VALID` でもQRを取得できない場合（`API-TKT-003` の `503`、またはQRを復元できない `409 CONSISTENCY_REVIEW_REQUIRED`）: QRを表示できないことを示し、Ticketを使用済み・取消済み・失効済みとは表示しない。以前に表示したQRを残さない。

QR Token形式、生成方式、hash、Scan APIは `SPEC-080` へ委譲する。

**Trace:** `FR-TKT-020`, `FR-KRK-026`, `FR-MYP-004`, `FR-XFN-018`, `BR-TKT-009`, `BR-CHK-001〜006`, `DI-030-007`, `UF-CHK-001`, `INV-010-05`.

### 18.8 `PG-MYP-008` Karaoke Reservation List

- **Route:** `/mypage/karaoke`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-KRK-003`
- **Purpose:** 本人Karaoke Reservationを日時・状態付きで一覧表示する。

**Fields per Reservation**

- 対象日
- `usage_start` / `usage_end` に基づく利用時刻
- Reservation State: `CONFIRMED` / `CANCELED`
- Karaoke Ticket State: `VALID` / `USED` / `CANCELED` / `EXPIRED`

Reservationに`USED`という独自Stateを作らず、利用済みはKaraoke Ticket `USED` で表す。

**Action:** Reservation選択 → `PG-MYP-009`。

**Trace:** `FR-KRK-024〜026`, `FR-MYP-005〜006`, `BR-KRK-013〜024`, `DI-030-007`, `DI-030-010`, `UF-MYP-001`, `UF-KRK-003`, `INV-010-05`, `INV-010-08`.

### 18.9 `PG-MYP-009` Karaoke Reservation Detail

- **Route:** `/mypage/karaoke/{reservation_ref}`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-MYP-002`, `UF-KRK-003`, `UF-CHK-002`
- **Purpose:** Reservation日時、Reservation / Ticket state、Order / Receipt導線を表示する。

**Fields**

- 対象日
- 利用開始時刻 / 利用終了時刻
- Reservation State
- Karaoke Ticket State
- 対応Order Link
- Receipt導線

**State**

- Reservation `CONFIRMED` + Ticket `VALID`: QR表示Action Enabled。
- Reservation `CONFIRMED` + Ticket `USED`: 利用済み。QR受付Action Disabled。
- Reservation `CANCELED`: 取消済み。Ticketを受付可能として表示しない。
- Ticket `CANCELED` / `EXPIRED`: 現在受付不可を明示。

**Trace:** `FR-KRK-024〜027`, `FR-MYP-005〜008`, `FR-MYP-010`, `BR-KRK-013〜024`, `BR-USR-004〜006`, `DI-030-007`, `DI-030-010`, `UF-KRK-003`, `UF-MYP-001〜002`, `INV-010-05`, `INV-010-08`.

### 18.10 `PG-MYP-010` Karaoke QR

- **Route:** `/mypage/karaoke/{reservation_ref}/qr`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-KRK-003`, `UF-CHK-002`
- **Purpose:** Karaoke受付用QRをReservation日時と同時に提示する。

**Required UI**

- 「Karaoke Ticket / Karaoke受付用」をEntry QRと明確に異なるタイトルで表示
- Reservation対象日
- 利用開始 / 終了時刻
- Reservation State
- Karaoke Ticket State
- QR表示領域

**State**

- Reservation `CONFIRMED` + Ticket `VALID`: QRを受付提示用に表示。
- Ticket `USED`: 「使用済み」を主表示し、受付可能QRとして扱わない。
- Reservation `CANCELED` またはTicket `CANCELED`: 「取消済み」。
- Ticket `EXPIRED`: 「失効済み」。

Entry QRと同じPage title、同じ権利名称、同じ補助説明だけに依存しない。権利種別をテキストで常時識別可能にする。

**Trace:** `FR-KRK-024〜026`, `FR-MYP-006`, `FR-XFN-018`, `BR-KRK-021〜024`, `BR-CHK-001〜008`, `DI-030-007`, `UF-CHK-002`, `INV-010-05`, `INV-010-08`.

### 18.11 `PG-MYP-011` Goods Purchase List

- **Route:** `/mypage/goods`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-GDS-002`
- **Purpose:** 本人Goods購入と会場受け渡し状態を一覧表示する。

**Fields per item**

- Goods名称
- 数量
- Goods Order Item State: `PENDING_PAYMENT` / `FULFILLABLE` / `CANCELED`
- Goods Handoff State: `PENDING` / `COMPLETED` / `VOID`（Handoffを持たないItemでは無し。Handoffは確定時に作られる）
- 対応Order State要約

**Display rule**

- `PENDING_PAYMENT`: 「支払未確定・受け取り不可」。
- `FULFILLABLE` + Handoff `PENDING`: 「会場受け取り待ち」。
- Handoff `COMPLETED`: 「受け渡し済み」。
- Item `CANCELED`（Handoff `VOID`、または支払前に注文が終了してHandoffが無い場合）/ Handoff `VOID`: 「取消済み・受け取り不可」。

**Trace:** `FR-GDS-012〜015`, `FR-MYP-009`, `BR-GDS-004〜013`, `DI-030-006`, `DI-030-010`, `DI-030-012`, `UF-GDS-002`, `UF-MYP-001`, `INV-010-07`, `INV-010-08`, `INV-010-10`.

### 18.12 `PG-MYP-012` Goods Purchase Detail

- **Route:** `/mypage/goods/{goods_item_ref}`
- **Actor:** Customer
- **Auth:** 必要
- **対応UF:** `UF-MYP-001`, `UF-MYP-002`, `UF-GDS-002`
- **Purpose:** Goods購入明細と会場Handoff可否・結果を表示する。

**Fields**

- Goods名称
- 数量
- 購入時単価 / 明細金額
- Goods Order Item State
- Goods Handoff State
- 会場受け取りに必要な案内
- 対応Order Link
- Receipt導線

**State / Customer-facing outcome**

| Item / Handoff | 表示 |
|---|---|
| `PENDING_PAYMENT` | 支払未確定。会場受け取り不可 |
| `FULFILLABLE` + `PENDING` | 会場受け取り可能 / 未受け渡し |
| `FULFILLABLE` + `COMPLETED` | 受け渡し済み。二回目受け取り不可 |
| `CANCELED` + `VOID` | 取消済み。受け取り不可 |
| `CANCELED`（Handoffなし。支払前に注文が終了した場合。`SPEC-030` §16.3） | 取消済み。受け取り不可 |

`COMPLETED` を通常操作で `PENDING` に戻すActionを一般利用者へ提供しない。

**Email failure:** Order `CONFIRMED` ならEmail未達でも本Pageを受取確認の正本導線として利用できる。

**Trace:** `FR-GDS-012〜015`, `FR-MYP-009〜010`, `FR-EML-011`, `BR-GDS-008〜013`, `BR-NTF-006`, `DI-030-010`, `DI-030-012`, `UF-GDS-002`, `UF-MYP-001〜002`, `INV-010-01`, `INV-010-07〜08`, `INV-010-10`.

## 19. System / Failure Page

### 19.1 `PG-XFN-002` Not Found

- **Route:** unmatched public/application routeのerror surface。固定URLへのredirectを必須としない。
- **Actor:** Guest / Authenticated User
- **Auth:** 不要
- **Purpose:** 存在しない公開Routeまたは公開対象として解決できないResourceに対し、内部情報を漏らさずNavigationを回復する。

**Content**

- 対象Pageを表示できないこと
- Event HomeへのLink
- 必要に応じて前Pageへ戻るLink

取得障害をNot Foundに偽装しない。公開対象でないAnnouncement等は公開内容を漏らさずNot Found相当でよい。

### 19.2 `PG-XFN-003` Access Denied / Ownership Failure

- **Route:** authorization failure surface。固定公開URLへ他者識別子を引き継いでredirectしない。
- **Actor:** Authenticated User
- **Auth:** 必要
- **対応UF:** `UF-MYP-002`
- **Purpose:** 認証済みだが対象操作または対象Dataへの権限が確認できない場合に、他者Dataを開示せず利用を回復する。

**Content**

- 対象を表示または操作できないこと
- Mypageへ戻るAction
- 本人所有一覧へ戻るAction

**Prohibited**

- 他者の氏名、Order State、Ticket State、購入内容を表示しない。
- 「そのOrderは他の利用者のものです」のように対象存在を必要以上に確定しない。
- retry Buttonだけで権限を獲得できるようにしない。

**Trace:** `FR-MYP-012`, `FR-XFN-003`, `FR-XFN-017`, `FR-XFN-025`, `BR-USR-006`, `DI-030-010`, `UF-MYP-002`, `INV-010-08`.

## 20. Domain State → UI State Mapping

### 20.1 Order

| Canonical State | UI分類 | 利用者向け意味 | 有効権利表示 |
|---|---|---|---|
| `PREPARED` | Pending / Retryable | 購入試行は記録済み、支払い未開始 | 不可 |
| `AWAITING_PAYMENT` | Pending | 支払い / Business Database反映待ち | 不可 |
| `CONFIRMED` | Success | 購入確定 | Purposeに応じて可 |
| `PAYMENT_FAILED` | Terminal Failure | 支払不成立 | 不可 |
| `CANCELED` | Terminal | 購入試行取消済み | 不可 |
| `EXPIRED` | Terminal | 購入試行失効 | 不可 |
| `REVIEW_REQUIRED` | Recovery Pending | 自動確定できず確認が必要 | 未確定権利は不可 |

### 20.2 Entry Ticket

| State | UI | QR |
|---|---|---|
| `VALID` | 利用可能 | 表示可 |
| `USED` | 使用済み | 受付可能として表示しない |
| `CANCELED` | 取消済み | 受付可能として表示しない |
| `EXPIRED` | 失効済み | 受付可能として表示しない |

### 20.3 Karaoke Slot / Hold / Reservation / Ticket

| Canonical State | UI |
|---|---|
| Slot `AVAILABLE` | 選択可能候補 |
| Slot `HELD` | 現在確保中・他Customerは購入不可 |
| Slot `SOLD` | 販売済み |
| Slot `SALES_STOPPED` | 販売停止 |
| Hold `ACTIVE` | 購入試行中。Reservation確定ではない |
| Hold `COMMITTED` | 確定購入に使用済み |
| Hold `RELEASED` | 当該確保は終了。再利用不可 |
| Hold `EXPIRED` | 確保期限切れ。新Holdが必要 |
| Reservation `CONFIRMED` | 予約確定 |
| Reservation `CANCELED` | 予約取消済み |
| Karaoke Ticket `VALID` | 受付利用可能 |
| Karaoke Ticket `USED` | 使用済み |
| Karaoke Ticket `CANCELED` | 取消済み |
| Karaoke Ticket `EXPIRED` | 失効済み |

### 20.4 Goods

| Canonical State | UI |
|---|---|
| Goods Order Item `PENDING_PAYMENT` | 支払未確定・受け取り不可 |
| Goods Order Item `FULFILLABLE` | 支払確定済み・Handoff stateに従い受け取り可否表示 |
| Goods Order Item `CANCELED` | 取消済み・受け取り不可 |
| Goods Handoff `PENDING` | 未受け渡し |
| Goods Handoff `COMPLETED` | 受け渡し済み |
| Goods Handoff `VOID` | 受け渡し対象外 |

### 20.5 Notification

本節の表示は `API-ORD-003.notification_summary` を入力とする。内部Notification State（`PENDING` / `SENT` / `FAILED_RETRYABLE` / `CANCELED`）を直接取得・表示しない（§16.2）。`notification_summary` はDomain Stateではない表示用DTOであり、内部Stateからの射影条件と優先順は `SPEC-120` §7.2（`EML-NTF-003`）がCanonical Ownerである。

| `notification_summary` | UI |
|---|---|
| `status = ATTENTION_REQUIRED` | Order `CONFIRMED` では §16.7 の非阻害通知を表示する。Business successを維持し、購入・権利を取消表示しない |
| `status = PENDING` | 必要なら「確認Email送信処理中」。購入状態へ影響させない |
| `status = SENT` | 通知送信済みを補助情報として表示してよい。受信箱への配送成功と断言しない |
| `status = NONE` | 有効な対象確認通知なし。送信成功と表示しない。購入権利には影響しない |
| `null`（サマリー取得障害） | 通知状態不明。`NONE` / `SENT` と推測せず、Order／権利の取得成功を失敗に変えない |

## 21. Pending / Failure / Retry UX Matrix

| Scenario | 主要表示 | 利用者Action | 禁止 |
|---|---|---|---|
| Public information loading | 取得中 | 待機 | Empty / 売り切れ断定 |
| Public information failure | 取得失敗 | 再取得 | 0件へ変換 |
| Authentication failure | Login未成立 | 再入力 / reset | 認証済み継続 |
| Auth Service一時障害 | 認証結果を確認できない | 後で再試行 | 未検証Identityで購入 |
| Purchase start failure | 購入開始未成立 | 条件再確認 / 再選択 | 支払済み表示 |
| Checkout start failure + `PREPARED` | 支払い画面開始失敗 | 同一Order retry | 新Orderを無条件作成 |
| `AWAITING_PAYMENT` | 支払い / 反映待ち | 同一Order状態再確認 | Success表示、新Order生成 |
| Browser Return + `AWAITING_PAYMENT` | Return済みだが未確定 | 状態再確認 | Browser Returnで確定 |
| `PAYMENT_FAILED` | 支払不成立 | 新規購入 | 同Orderを `PREPARED` に戻す |
| 売り切れ | capacity不足 | 数量/Offering再選択 | 確保なしCheckout |
| Slot競合 | Slot取得失敗 | scheduleへ戻る | 同Slotを購入可能表示 |
| Inventory競合 | 在庫確保失敗 | 数量/商品再選択 | 未確保Checkout |
| Purchase Limit超過 | 上限到達 | 購入内容見直し | 並行retryで回避 |
| Cart内Itemが購入不可 | Item単位の購入不可理由 | 数量変更 / 削除 | 購入可能と表示、購入手続きを有効化 |
| Cart購入開始で一部Item不成立 | 購入開始未成立（Order未作成） + 不成立Itemと理由 | Item見直し / 再試行 | 一部のItemだけのOrder作成、確保途中のAllocation |
| Cart現在状態の取得Failure | 状態を確認できない | 再取得 | 空のCart表示、購入可能と表示 |
| Cartが空 | カートは空です | 商品選択へ | 取得失敗との混同 |
| Hold期限切れ | Slot確保失効 | Slotを選び直す | 同Hold再利用 |
| Email failure | 購入は確定、Email未達 | Mypageで確認 | 購入failure化 |
| `REVIEW_REQUIRED` | 状態確認中 | 同Order状態再確認 | Success表示、新権利生成retry |
| Ownership failure | 対象を表示できない | 本人一覧へ戻る | 他者Data表示 |
| Not Found | Pageを表示できない | Homeへ | 内部情報露呈 |

## 22. Browser Reload / Back / Revisit

- `PG-XFN-001`、`PG-MYP-004` のreloadは同一Orderを再取得し、新Orderを作らない。
- Ticket / QR Pageのreloadは既存Ticketを再取得し、新Ticketを発行しない。
- Karaoke Reservation Pageのreloadは既存Reservation / Ticketを再取得し、新Hold / Reservationを作らない。
- Goods Pageの購入Action以前のreloadはread only。購入開始後はOrder Referenceに基づく既存状態へ復帰できる。
- `PG-CRT-001` のreloadはBrowser側のCartを再取得し、現在の価格・販売状態を表示し直す。新Orderを作らない。
- Browser backで古い「購入可能」「空きあり」「在庫あり」表示へ戻っても、次のwrite operationではServer-side current stateを再検証する。

Trace: `FR-XFN-012`, `FR-XFN-026`, `BR-SAL-005〜007`, `BR-ORD-006〜009`, `DI-030-012`, `INV-010-10`.

## 23. Receipt導線

Receiptは独立した本システム内Canonical Pageを作らず、対象Orderから利用可能なStripe Receipt情報への導線として扱う。

- `PG-XFN-001` `CONFIRMED`
- `PG-MYP-004`
- `PG-MYP-009`
- `PG-MYP-012`

で対応Orderへの導線またはReceipt linkを表示できる。

Receipt linkがまだ利用可能でない場合、Receiptの存在を捏造しない。Stripe側Receiptの具体取得方式、URL寿命、Refund表示等は `SPEC-070` が定義する。

## 24. Responsive仕様

### 24.1 Breakpoint非依存要件

具体px値やCSS frameworkは固定しないが、Mobile / Desktopの両方で次を満たす。

- 公開情報閲覧、Account登録/Login、Entry購入、Karaoke Slot選択、Goods購入、Order状態確認、Mypage、QR表示を完遂可能。
- Responsive変更でPrimary Action、Canonical State、Error / Pending表示を消失させない。
- 表形式情報はMobileでカードまたは横スクロール等へ変換してよいが、State・日時・Actionを欠落させない。
- Karaoke 1時間bucketはMobileでも対象時刻とSlot選択可能数を識別可能にする。
- QR PageはMobile会場提示をPrimary use caseとして、QRを十分な大きさで表示できる領域を確保する。
- Mobile NavigationでMypage各領域へ到達可能にする。
- Cart内容の確認、数量変更、削除、購入手続き、購入不可理由の確認を完遂可能。
- Global Headerの主要CTAとCartをMobileでも到達可能にする（§8.5）。

### 24.2 QR表示

- QRの周辺に十分な余白を確保する。
- QR自体だけで権利種別を判断させず、Entry / KaraokeのテキストLabelを併記する。
- 画面狭小時でもReservation日時やTicket StateをQRと同時に確認可能にする。

### 24.3 表示表現の差し替え容易性

視覚表現は、本書が定めるPage構成、Section順序、Canonical State、Actionの意味を変えずに差し替えられなければならない。

- 色、書体、余白、角丸、装飾、Hero背景やKey Visualなどのデザイン素材を変更しても、Page構成、Section順序、Canonical Stateに対応する表示の意味、Action、Accessibility要件（§25）は変わらない。
- デザイン素材（装飾画像、ロゴ、背景等）はBusiness Domain Dataではない。素材が未設定または取得できない場合も、情報Sectionと購入Flowを表示・完遂できる。
- Canonical Stateの表示意味（例: Order State、Ticket State）は、色や形状だけに依存せずText labelを併用する（§25）。

## 25. Accessibility仕様

- 主要Action、Navigation、Form controlはKeyboard操作可能にする。
- Focus順序をDOM上の論理順序と一致させる。
- Loading / Error / Pending / Success / Ticket stateを色だけで区別しない。Text labelまたはIcon + accessible nameを併用する。
- Form validation errorは対象入力とプログラム上関連付け、送信後にError summaryまたは最初のErrorへ到達可能にする。
- 状態再取得により `AWAITING_PAYMENT -> CONFIRMED` 等が変化した場合、screen reader利用者が変化を認識できる通知領域を設ける。
- LinkはNavigation、ButtonはActionとして使い分ける。
- Dialog / Drawerを使用する場合、開いた際のFocus移動、Focus trap、Escape等の閉じる手段、閉じた後のFocus returnを提供する。
- Disabled Actionは理由を周辺Textで示す。Colorやpointer stateだけに依存しない。
- Heading hierarchyをPage titleから論理的に構成する。
- QR状態が無効な場合、QRを隠すだけでなく「使用済み / 取消済み / 失効済み」をTextで明示する。
- Section見出し（Heading level 2 / 3）は、画面内に表示された際にフェードインしてよい。演出は、JavaScriptが無効でも、動きの軽減を設定した利用者（`prefers-reduced-motion`）でも、見出しを最初から表示する。見出しはDOM上に常に存在し、演出の有無で読み上げ・Focus順序・Heading hierarchyを変えない。

## 26. Security / Ownership表示境界

### 26.1 UIはSecurity Boundaryではない

NavigationやButtonをHiddenにしてもAuthorizationが成立したとはみなさない。認証・認可の詳細は `SPEC-060`、API側検証は `SPEC-110` が定義するが、本書の全保護PageはServer-side検証結果に依存する。

### 26.2 他者Dataを先に描画しない

Owner限定PageではData payload取得前にOwnership検証が成立していなければならない。Client側で他者Dataを取得してからHideする実装は禁止する。

### 26.3 Sensitive information

一般利用者Pageへ以下を主要表示しない。

- Password / Credential
- Server-only Secret
- Stripeの機微な決済情報
- QR Token内部値をTextとして露出することを前提としたUI
- 他者のBusiness Profile情報
- Administrator / Staff専用の内部運用情報

### 26.4 Cart

- Cartには参照と数量だけを保持し、価格・金額・在庫・販売可否・Owner・Role・個人情報・Secretを保持しない。
- Cartに表示する金額は表示用であり、購入時の金額はServer-sideで再計算される。
- Cartの内容を知っていること、またはCartの内容をそのまま送信することを、購入成立・権限・販売可否の根拠にしない。

## 27. Administrator / Staff画面との境界

SPEC-050では以下だけをCanonicalに定義する。

- 一般利用者領域と運用領域は別Navigation / Access boundaryを持つ。
- 一般利用者PageからAdministrator / Staff専用Actionを実行できるcontrolを提供しない。
- CustomerはEntry QR / Karaoke QR / Goods受け取り情報を提示する側のPageを利用する。
- Staff / AdministratorがQR Scan、Check-in、Goods Handoff更新を行う個別画面は `SPEC-130` のCanonical Owner範囲である。
- `FR-ADM-001`, `FR-ADM-019〜020`, `FR-STF-001`, `FR-STF-016` に関係するUI境界として、一般利用者Pageが高権限操作を肩代わりしない。

## 28. Traceability Matrix — Page to User Flow

| Page | User Flow |
|---|---|
| `PG-PUB-001〜003` | `UF-PUB-001` |
| `PG-TKT-001` | `UF-PUB-001`, `UF-CRT-001`, `UF-TKT-001` |
| `PG-KRK-001〜002` | `UF-KRK-001` |
| `PG-KRK-003` | `UF-PUB-002`, `UF-KRK-001〜002` |
| `PG-GDS-001` | `UF-PUB-001`, `UF-GDS-001` |
| `PG-GDS-002` | `UF-CRT-001`, `UF-GDS-001` |
| `PG-CRT-001` | `UF-CRT-001`, `UF-PUB-002`, `UF-TKT-001`, `UF-GDS-001` |
| Global Header / Footer | `UF-PUB-001`, `UF-CRT-001` |
| `PG-AUTH-001` | `UF-AUTH-001`, `UF-PUB-002` |
| `PG-AUTH-002` | `UF-AUTH-002`, `UF-AUTH-007` |
| `PG-AUTH-003` | `UF-AUTH-003`, `UF-PUB-002`, `UF-AUTH-007` |
| `PG-AUTH-004〜005` | `UF-AUTH-005`, `UF-AUTH-007` |
| Logout Action | `UF-AUTH-004` |
| `PG-XFN-001` | `UF-TKT-001`, `UF-KRK-002`, `UF-GDS-001`, `UF-CRT-001`, `UF-XFN-001`, `UF-XFN-003〜004` |
| `PG-MYP-001〜012` | `UF-MYP-001`; detail ownership failureは `UF-MYP-002` |
| `PG-MYP-006〜007` | `UF-CHK-001` のCustomer側提示 |
| `PG-MYP-008〜010` | `UF-KRK-003`; `PG-MYP-009〜010` は `UF-CHK-002` のCustomer側提示 |
| `PG-MYP-011〜012` | `UF-GDS-002` のCustomer側確認 |
| `PG-XFN-003` | `UF-MYP-002` |

## 29. Traceability Matrix — Requirement / Rule Coverage

### 29.1 Public

- `FR-PUB-001〜006`, `FR-PUB-011`, `FR-PUB-013〜014` → `PG-PUB-001〜003`
- `FR-PUB-014〜015` → Global Header / Footer（§8.5）
- `FR-PUB-007`, `FR-PUB-010`, `FR-PUB-012` → `PG-TKT-001`
- `FR-PUB-008`, `FR-PUB-010` → `PG-KRK-001〜003`
- `FR-PUB-009〜010` → `PG-GDS-001〜002`
- `BR-EVT-001〜004` → `PG-PUB-001〜003`

### 29.2 Authentication / Ownership

- `FR-AUTH-001〜009`, `FR-AUTH-014` → `PG-AUTH-001〜005` + Logout Action
- `FR-AUTH-010〜012`, `FR-MYP-011〜012` → `PG-MYP-002`
- `FR-XFN-001〜004`, `FR-XFN-017`, `FR-XFN-025` → Authentication Continuation、全保護Page、`PG-XFN-003`
- `BR-USR-001〜007`, `DI-030-010`, `INV-010-08` → 全Mypage / Purchase Status ownership boundary

### 29.3 Entry Ticket

- `FR-TKT-001〜006`, `FR-TKT-025〜026` → `PG-TKT-001`、`PG-CRT-001`
- `FR-TKT-007〜010` → `PG-CRT-001`、`PG-XFN-001`
- `FR-TKT-011〜018` → `PG-XFN-001`
- `FR-TKT-019〜024` → `PG-MYP-004〜007`
- `BR-SAL-*`, `BR-ORD-*`, `BR-TKT-*`, `DI-030-001〜004`, `DI-030-009〜012` → Entry purchase / status / ticket pages

### 29.4 Karaoke

- `FR-KRK-001〜007` → `PG-KRK-001〜002`
- `FR-KRK-008〜016` → `PG-KRK-003`
- `FR-KRK-017〜023`, `FR-KRK-027` → `PG-XFN-001`
- `FR-KRK-024〜026` → `PG-MYP-008〜010`
- `FR-KRK-030` → `PG-KRK-001〜003` の販売停止表示のみ。管理操作は `SPEC-130`
- `BR-KRK-*`, `BR-XFN-001〜004`, `DI-030-003`, `DI-030-005`, `DI-030-007`, `DI-030-009〜012` → Karaoke各Page

### 29.5 Goods

- `FR-GDS-001〜008`, `FR-GDS-011`, `FR-GDS-016〜017` → `PG-GDS-001〜002`
- `FR-GDS-009〜010` → `PG-XFN-001`
- `FR-GDS-012〜015` → `PG-MYP-011〜012`
- `BR-GDS-*`, `DI-030-006`, `DI-030-009〜012` → Goods各Page

### 29.6 Mypage / Notification / Cross-functional

- `FR-MYP-001〜012` → `PG-MYP-001〜012`
- `FR-EML-001` → Authentication pages
- `FR-EML-002〜012` → `PG-XFN-001`, `PG-MYP-004`, `PG-MYP-009`, `PG-MYP-012`
- `FR-XFN-009〜013`, `FR-XFN-019〜021`, `FR-XFN-027〜029`, `FR-XFN-032` → `PG-XFN-001` と共通Pending / Failure UX
- `BR-NTF-001〜006`, `DI-030-008`, `DI-030-012`, `INV-010-06`, `INV-010-10` → Email failure表示とretry分離

### 29.7 Admin / Staff UI境界

- `FR-ADM-001`, `FR-ADM-019〜020` → 一般利用者Navigationから高権限Actionを分離
- `FR-ADM-012` → Karaoke販売停止の利用者側表示だけ
- `FR-ADM-017` → Goods HandoffのCustomer側状態表示だけ
- `FR-ADM-021` → `REVIEW_REQUIRED` のCustomer側表示だけ
- `FR-STF-001〜016` → Entry / Karaoke QRのCustomer提示側まで。本書はStaff個別画面を所有しない

### 29.8 Cart / 複合購入

- `FR-CRT-001〜005`, `FR-CRT-012` → `PG-CRT-001`、`PG-TKT-001`、`PG-GDS-002`、Global Header（§8.5）
- `FR-CRT-006` → `PG-CRT-001`、`PG-AUTH-003`（Continuation Intent）
- `FR-CRT-007〜008`, `FR-CRT-011` → `PG-CRT-001`
- `FR-CRT-009〜010` → `PG-XFN-001`、`PG-MYP-004`
- `BR-ORD-013〜020`, `DI-030-013` → `PG-CRT-001`、`PG-XFN-001`

## 30. System Invariant UI Coverage

| Invariant | SPEC-050でのUI具体化 |
|---|---|
| `INV-010-01` 購入情報を失わない | Checkout開始失敗後も `PREPARED` OrderをPurchase Status / Mypageから追跡可能にする |
| `INV-010-02` Orderを二重確定しない | reload / status retryで同じOrderを再取得し、Success時も既存結果を表示する |
| `INV-010-03` Ticketを二重発行しない | Page reloadでTicketを作成せず既存Ticketを表示する |
| `INV-010-04` Karaoke Slotを二重販売しない | `HELD` / `SOLD` を購入不可表示し、競合時に選び直しへ戻す |
| `INV-010-05` QR Ticketを二重利用させない | `USED` / `CANCELED` / `EXPIRED` QRを受付可能表示にしない |
| `INV-010-06` Email失敗で購入確定をRollbackしない | `CONFIRMED` を維持しEmail failureを非阻害Bannerとして表示する |
| `INV-010-07` 決済確定と権利発行を中途半端に残さない | `AWAITING_PAYMENT` / `REVIEW_REQUIRED` をSuccessにしない。複合Orderの一部Itemだけを有効権利として表示しない |
| `INV-010-08` 所有権と権限をServer-sideで検証する | Mypage / Purchase StatusでOwnership-safe Detailを必須化する |
| `INV-010-09` 金額をClient入力だけで確定しない | UI合計・Cart小計は表示用であり購入時Server-side金額を再取得する |
| `INV-010-10` 外部処理の再送に耐える | 状態確認retry、Checkout retry、新規購入をUI上でも分離する |

## 31. E2E観点の最低Page Acceptance

以下は `SPEC-170` のTest Case詳細ではなく、Page specificationとして実装が満たすべき観測可能条件である。

1. GuestがEvent / Announcement / Entry / Karaoke / Goods公開情報を認証なしで閲覧できる。
2. 公開取得FailureがEmpty / 売り切れへ化けない。
3. Guestが購入Actionを選ぶとLogin / Account登録へ進み、認証後に安全な論理目的へ復帰できる。
4. Entry販売Pageが販売開始前、販売中、販売終了、販売停止、売り切れ、Purchase Limit超過を区別できる。
5. Karaoke scheduleが日付、1時間bucket、Slot `AVAILABLE / HELD / SOLD / SALES_STOPPED` を区別できる。
6. Goods Pageが販売期間外、販売停止、売り切れ / 在庫不足を区別できる。
7. Entry / Karaoke / GoodsのCheckout開始失敗後、既存 `PREPARED` Orderを追跡できる。
8. Browser Return直後にOrder `AWAITING_PAYMENT` なら購入Successと表示しない。
9. `CONFIRMED` だけがPurposeに対応する確定権利を表示する。
10. `PAYMENT_FAILED`, `CANCELED`, `EXPIRED`, `REVIEW_REQUIRED` を別Outcomeとして表示する。
11. `AWAITING_PAYMENT` / `REVIEW_REQUIRED` の状態再確認は新Orderを作らない。
12. Terminal Orderから再購入するときは「新規購入」として販売Pageへ戻る。
13. Karaoke Hold失効後は同Holdを再利用せずSlot再選択へ戻る。
14. MypageがProfile、Order、Entry、Karaoke、Goodsへ到達可能である。
15. Mypage Order一覧が7つのCanonical Order Stateを区別できる。
16. Entry / Karaoke Ticketの `VALID / USED / CANCELED / EXPIRED` を区別できる。
17. Entry QRとKaraoke QRを権利種別・画面タイトル・補助情報で混同しにくくする。
18. Goods `PENDING_PAYMENT / FULFILLABLE / CANCELED` とHandoff `PENDING / COMPLETED / VOID` を区別できる。
19. Email failureでも `CONFIRMED` purchaseと権利をMypageで確認できる。
20. 他者Referenceを指定しても他者Dataを描画しない。
21. Mobile / Desktop両方で主要Flowを完遂できる。
22. Keyboard操作、Form error関連付け、非色依存State表示、状態変化通知を満たす。
23. 一般利用者PageにAdministrator / Staff専用操作を混在させない。
24. GuestがEntry TicketとGoodsをCartへ追加し、数量変更・削除でき、購入手続きでLoginへ進み、認証後にCartへ復帰して内容が保持される。
25. Cartが各Itemの購入不可理由を区別して表示し、購入不可Itemがある間は購入手続きを有効にしない。
26. Cartの購入開始でいずれかのItemが成立しない場合、Orderが作成されず、Cart内容が保持され、成立しなかったItemと理由が示される。
27. Entry TicketとGoodsを含む複合Orderの `CONFIRMED` で、Entry TicketとGoodsの両方を確認できる。`AWAITING_PAYMENT` / `REVIEW_REQUIRED` ではどちらも有効権利として表示しない。
28. Karaoke SlotをCartへ追加できず、Cartに「Karaokeは別購入・別支払い」の案内が表示される。
29. Global Headerの主要CTAとCartが全Pageから到達でき、Sponsor Logoは `PUBLISHED` のみ表示され、0件なら領域が表示されず、取得失敗でも他のContentが操作できる。

## 32. 下流Canonical Ownerとの境界

| SPEC | SPEC-050から委譲する詳細 |
|---|---|
| `SPEC-060 Authentication / Authorization` | Session、cookie / token取扱い、Email確認後Access、Role Assignment、Permission Matrix、AuthN/AuthZ判定詳細 |
| `SPEC-070 Order / Payment` | Stripe Checkout Session、Event別処理、Webhook、Refund、Receipt取得実装、Checkout期限 |
| `SPEC-080 Ticket / QR / Check-in` | QR Token形式、Token lifecycle、Scan API、受付有効期間、Ticket検証詳細 |
| `SPEC-090 Karaoke Reservation` | Hold具体秒数、Slot生成、排他Scope、時間外受付、Hold解放詳細 |
| `SPEC-100 Database Design` | Table / Column / Index / Constraint / Referenceの物理表現 |
| `SPEC-110 API Specification` | Endpoint、Request / Response、HTTP Status、Error code |
| `SPEC-120 Email Notification` | Template全文、通知種別詳細、Provider処理、retry回数 |
| `SPEC-130 Admin / Staff` | 運用Page、Filter、QR Scan UI、Handoff更新UI、例外操作 |
| `SPEC-140 Security` | CSRF / CORS / Secret / Threat model等のSecurity Control詳細 |
| `SPEC-150 Reliability / Error Recovery` | retry回数、Backoff、Consistency Review解消、Runbook |
| `SPEC-160 Observability / Audit Log` | Audit Event、Log / Metric / Trace schema |
| `SPEC-170 Test Specification` | Page / State / Branchごとの具体Test Case |
| `SPEC-200 System Acceptance Criteria` | 完成システム全体の最終Acceptance判定 |

## 33. 実装禁止事項

以下のUI実装を禁止する。

- Browser Returnだけで「購入完了」と表示する
- `AWAITING_PAYMENT` を「支払済み」「予約確定」「受け取り可能」と表示する
- `REVIEW_REQUIRED` を通常Successへ丸める
- 公開取得Failureを0件、売り切れ、未設定等の正常Stateへ変換する
- Guestのまま購入Order / Karaoke Hold / Mypage Data取得を成立させる
- URL Referenceを知っていることだけで他者Dataを表示する
- 他者DataをClientへ取得してからHideする
- `PAYMENT_FAILED` / `CANCELED` / `EXPIRED` の再購入Buttonで同じOrderを `PREPARED` へ戻す
- Hold `EXPIRED` / `RELEASED` 後に同HoldのCheckoutを再開する
- Browser reloadで新Ticket / Reservation / Handoffを生成する
- Entry Ticket `USED / CANCELED / EXPIRED` に通常受付用QRを表示する
- Karaoke Ticket `USED / CANCELED / EXPIRED` に通常受付用QRを表示する
- Reservation `CANCELED` を予約有効として表示する
- Goods `PENDING_PAYMENT` を会場受け取り可能と表示する
- Cartの金額・在庫・販売可否・Ownerを権威値として購入開始する
- Cartへの追加・変更・削除をもって、販売確保または購入成立と表示する
- Karaoke SlotをCartへ追加できるUIを提供する、またはKaraokeをEntry Ticket / Goodsと同じOrderにまとめる
- Cart購入開始で一部のItemだけのOrderを作る、または確保途中のAllocationを残す
- 複合Orderで一部のItemだけを有効権利として表示する
- Cartの現在状態の取得Failureを空のCartとして表示する、またはItemを購入可能と表示する
- Sponsor Logoの取得失敗を理由に他の公開Contentの表示・操作を妨げる、または公開対象でないSponsor Logoを表示する
- Goods Handoff `COMPLETED` を未受け取りへ通常UIから戻す
- Email failureを購入failureとして表示する
- Notification retryを購入再試行Buttonとして扱う
- Mobile layoutでActionまたは重要Stateを非表示にしてFlow完遂不能にする
- 一般利用者PageへAdministrator / Staff専用操作を配置する

## 34. 受入条件

本仕様書は以下をすべて満たす場合に成立する。

1. 一般利用者向け主要Pageに一意なPage IDとRouteがある。
2. Event概要、開催日時、会場・アクセス、注意事項、FAQ、Announcementを具体化している。
3. Entry / Karaoke / Goods公開販売Pageがある。
4. Karaoke対象日、1時間単位空き状況、個別Slot選択がPageへ割り当てられている。
5. Account登録、Email確認、Login、Password reset開始・完了、Logout後Navigationが定義されている。
6. Guestから認証必須Actionへの遷移と、認証後Continuationが定義されている。
7. Entry Ticket購入の販売条件、数量、Cart追加、購入手続き（`PG-CRT-001`）での購入開始、Checkout開始失敗、Browser Return、7つのOrder State、Ticket / QR、Order / Receipt導線がPageへ対応している。
8. Karaoke購入のSlot 4状態、Hold期限切れ、競合、Purchase Limit、Checkout失敗、Browser Return、Reservation / Ticket state、QR、Order / Receipt導線がPageへ対応している。
9. Goods購入の販売状態、在庫競合、`PENDING_PAYMENT / FULFILLABLE / CANCELED`、Handoff `PENDING / COMPLETED / VOID`、Order / Receipt導線がPageへ対応している。
10. MypageにOverview、Profile、Order一覧 / 詳細、Entry Ticket / QR、Karaoke Reservation / QR、Goods / Handoffがある。
11. Browser ReturnとBusiness Confirmationを分離している。
12. `PREPARED`, `AWAITING_PAYMENT`, `CONFIRMED`, `PAYMENT_FAILED`, `CANCELED`, `EXPIRED`, `REVIEW_REQUIRED` を画面上で区別する。
13. Ticket `VALID / USED / CANCELED / EXPIRED` を画面上で区別する。
14. Slot競合、Inventory競合、Purchase Limit超過、Hold期限切れを異なるFailureとして扱う。
15. Email failureでも購入Successと権利確認を維持する。
16. Retry、同一Order状態確認、新規Business Attemptを混同しない。
17. Ownership failureで他者Dataを表示しない。
18. URL ReferenceをAuthorization根拠にしない。
19. Mobile / Desktopで主要Flowを完遂できる。
20. Accessibility最低要件が定義されている。
21. Administrator / Staff個別画面を `SPEC-130` から奪っていない。
22. Role Permission Matrix、Stripe Event、API Endpoint、QR Token形式、Hold具体秒数、DB物理設計を本書でCanonical定義していない。
23. `FR-*`, `BR-*`, `DI-030-*`, `UF-*`, `INV-010-*` へ追跡可能である。
24. 長期運用される完成システムを対象とし、MVP / Step等でPage仕様を分断していない。
25. `SPEC-000` のCanonical Owner / `depends_on` / Upstream Change Request規則に従っている。
26. Cart Page（`PG-CRT-001`）があり、Entry TicketとGoodsの追加、数量変更、削除、現在状態の表示、購入不可理由、購入手続きが定義されている。
27. Entry TicketとGoodsの購入開始がCart経由であり、Karaokeはカートに入らず別Orderとして購入する。
28. Cart購入開始の一部Item不成立でOrderを作らず、Cart内容を保持する表示が定義されている。
29. 複合Orderの `CONFIRMED` 内容と、`CONFIRMED` 以外で一部ItemだけをSuccessにしない表示が定義されている。
30. Global Header / Footer、主要CTA、Sponsor Logo表示、デザイン表現の差し替え容易性（§24.3）が定義されている。

## 35. 上流仕様変更要求

他仕様書への新規Upstream Change Requestはない。上流の `FR-CRT-012` への要求は `UCR-020-001` として `SPEC-020` §22 に記録し、`SPEC-020 v2.1.0` で本文へ取り込んだ。

`SPEC-030` `UCR-030-006`（金額の上限 `BR-SAL-011`）を、v2.4.0で §14A.1 Purchase start resultへ反映した。購入開始で合計が上限を超える場合の `422 DOMAIN_RULE_VIOLATION` を、Orderが作成されていないことと、合計金額が1回の支払いの上限を超えることとして示し、Cart内容を保持する。Page ID・Route・Fieldは変更しない。要求・理由・検討した別案は `SPEC-030` §28 に記録した。

`SPEC-030` `UCR-030-007`（1つのOrderのItemは同じEventに属する `BR-ORD-021`）を、v2.6.0で §14A.1 Purchase start resultへ反映した。`API-PUR-CART-001` は、Cartに別のEventの商品が含まれる場合を、金額の上限と同じ `422 DOMAIN_RULE_VIOLATION`（`details: null`）で返すため、`422` の表示を、Cartの内容を1回の購入にまとめられないこと（合計金額が1回の支払いの上限を超える、または別のEventの商品が含まれる）として示す形に改めた。Cart内容を保持する扱いは変えない。Page ID・Route・Fieldは変更しない。当releaseのEventは高々1件であり、別のEventの商品が含まれる場合は規則に反した状態でだけ生じる。要求・理由・検討した別案は `SPEC-030` §28 に記録した。

`SPEC-030` `UCR-030-003`（支払前に終端したOrderのGoods Order Itemを `CANCELED` にし、Handoffを作らない）を、v2.3.0で §18.11（Handoffを持たないItem、取消済みの表示）と §18.12（`CANCELED` でHandoffなしの行）へ反映した。要求・理由・検討した別案は `SPEC-030` §28 に記録した。

本書内の記述の不整合と不足を解消する次の要求を本文へ取り込んだ（`UCR-050-001` / `UCR-050-002` は v2.1.1、`UCR-050-003` は v2.2.0）。現在の契約は本文を正とし、以下の記録を別の契約として実装しない。

### UCR-120-001 — INCORPORATED（SPEC-120起票）

- **Status:** `INCORPORATED`（`SPEC-120 v3.0.0`、本書 v2.5.0）。現在の契約は本文を正とし、本記録は経緯である。
- **内容:** Email ProviderをResendからZoho ZeptoMailに変えた（`SPEC-120` §61 `UCR-120-001`。プロジェクト所有者の決定、2026-11-17）。認証EmailのSMTPの名前を変えた（Neon標準Templateと独自本文Webhookを用いないことは変えない）。版はMINORとした（`SPEC-000` §7.2。利用者の決定、2026-12-09）。

### UCR-110-034 — INCORPORATED（SPEC-110起票）

- **Status:** `INCORPORATED`（`SPEC-110 v2.44.0`、本書 v2.7.0）。現在の契約は本文を正とし、本記録は経緯である。
- **内容:** `SPEC-110` §33 の `API-TKT-002` は、Ticket StateとCheck-inが食い違っていても（`SPEC-080` §43）保存値をそのまま返す。§18.6 の「受付に使用できるかどうか」を `state` だけから表示すると、`VALID` でCheck-inがある不整合のTicketを「入場受付に利用可能」と表示し、QR Actionを有効にしてしまう（実際のCheck-inは `SPEC-080` `TQR-REC-006` により成立しない。Pull Request #219 のレビューで検出）。§18.6 のState / Actionの表を `state` と `check_in` で判定する形にし、`VALID` で `check_in` がある行を加えた。`USED` でCheck-inがない不整合は、既存の `USED` の行（QRを通常受付用として開かない）のままでよい。版はMINORとした（表示の条件の追加）。要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-034` に記録した。
- **本書側反映:** §18.6。Page ID、Route、§18.5、§18.7 は変更しない。

### UCR-110-035 — INCORPORATED（SPEC-110起票）

- **Status:** `INCORPORATED`（`SPEC-110 v2.46.0`、本書 v2.8.0。プロジェクト所有者の決定、2026-12-31）。現在の契約は本文を正とし、本記録は経緯である。
- **内容:** `SPEC-110` §33 `API-TKT-003` は、`VALID` でCheck-inがあるTicketと、保存したQR Tokenを復元できないTicketにQRを返さない。§18.7 のStateにこの2つの場合の表示を加えた。要求・理由・検討した別案は `SPEC-110` §66 `UCR-110-035` に記録した。
- **本書側反映:** §18.7。Page ID、Route、§18.6 は変更しない。

### UCR-050-001 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-050 v2.1.1`）
- 対象: SPEC-050（§20.5）
- 現在の仕様（改訂前）: §20.5 は内部Notification State（`PENDING` / `SENT` / `FAILED_RETRYABLE` / `CANCELED`）ごとのUIを定めていた。§16.2 は「内部Notification stateは直接取得しない」とし、§16.7 は `API-ORD-003.notification_summary`（`NONE` / `PENDING` / `SENT` / `ATTENTION_REQUIRED`、取得障害時null）で表示を定めていた。§20.5 には `NONE` とnullの行がなかった。
- 要求する変更: §20.5 を `notification_summary.status`（`NONE` / `PENDING` / `SENT` / `ATTENTION_REQUIRED`）とnullの5行に書き換え、内部Stateとの対応は `SPEC-120` §7.2（`EML-NTF-003`）を参照する形にする。
- 理由: 同一書内で、UIの入力を内部Stateとするか所有者向け射影とするかが二通りに読めるため。
- 変更しない場合の影響: UI実装・Testが内部Stateを入力にした表示対応を残し、§16.2 に反する実装を誘発しうる。
- 影響を受ける可能性がある仕様書: SPEC-120, SPEC-170
- **本書側反映:** §20.5。§16.2 / §16.7 の意味は変更しない。
- **残作業:** なし。`SPEC-120` §7.2、`SPEC-110` `API-ORD-003`、`SPEC-170` `TST-API-008` / `TC-API-008-001` は改訂前から同じ射影を定めており、変更を要しない。

### UCR-050-002 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-050 v2.1.1`）
- 対象: SPEC-050（§14A.1 Purchase start result）
- 現在の仕様（改訂前）: §14A.1 Purchase start result は、一部Item不成立の例に「Allocation競合」を挙げていた。`SPEC-110` `API-PUR-CART-001` の `item_failures[].reasons` は `API-PUR-ELG-001` の9 codeの有限集合で、Allocation競合専用のcodeを持たない。
- 要求する変更: §14A.1 の当該箇所に「購入開始時の確保競合は `SOLD_OUT` または `INSUFFICIENT_QUANTITY` として示す（`SPEC-110` `API-PUR-ELG-001` の理由集合）」と明記する。
- 理由: UIが表示すべき理由の集合を、APIの有限集合と一対一に読めるようにするため。
- 変更しない場合の影響: 実装者が、正本に無い競合専用の理由やcopyを作るおそれがある。
- 影響を受ける可能性がある仕様書: SPEC-110, SPEC-170
- **本書側反映:** §14A.1 Purchase start result。Cart Itemの購入不可理由の表、§21、§34 は変更しない。
- **残作業:** なし。`SPEC-110` の理由集合と `SPEC-170` `TC-API-004-001` / `TC-API-005-001` は変更を要しない。`SPEC-040` §16.3 / §16A.3 のAllocation競合は事象の定義であり、理由codeを定めない。

### UCR-050-003 — INCORPORATED

- **Status:** `INCORPORATED`（`SPEC-050 v2.2.0`）
- 対象: SPEC-050（§15.0）
- 現在の仕様（改訂前）: §15.0 は `PG-AUTH-001` / `PG-AUTH-003` でEmail+Password、Google、Email OTP、Magic Linkの4方式を共通提供し、Googleの取消・閉じるはGuestのまま同画面へ戻す、Magic Linkは別端末で開いても元画面を自動認証済みとしない、と定めていた。Guestでない利用者がGoogle / Magic Linkを選んだ場合の表示と、本画面の外で成立した結果をどの画面で受けるかは定めていなかった。
- 要求する変更: GoogleとMagic Linkを `FR-CRT-012` の外部完了認証と位置付け、Guestでない利用者（Email未確認のSessionを持つ利用者を含む）にはGoogleとMagic Linkの開始を無効として示しLogoutが必要であることを示すこと、Guestでない利用者のSession中にEmail+PasswordまたはEmail OTPによるLoginが成立した場合のCartは `FR-CRT-012` の有効Session中の再Loginに従うこと、結果は外部完了認証の戻りで表示された `PG-AUTH-001` / `PG-AUTH-003` で受け、元の画面・戻りの遷移が起きていない他のTab・再読込または履歴の移動で再表示された画面では受けないこと、結果を受けた画面では `SPEC-060` §13 の順序で進めること、Sessionを確認できない場合と取消・失敗・期限切れを同画面で認証未成立として示すことを明記する。新しいPage IDを追加しない。
- 理由: `SPEC-060` §13 の順序をGoogle / Magic Linkにも適用し、`SPEC-110` §23.1 の「最終SPA復帰先は既存の安全なContinuation」を保ったまま、Email未確認のIdentityを直接Continuationへ戻さないため。Guestでない利用者の開始を無効にすることで、`FR-CRT-012` の再LoginのCart clearを本画面の外で完了する方式でも成り立たせるため。結果を受ける画面を一つに定め、同じBrowserに結果を確認しうる画面が複数ある場合の判定を一つにするため。
- 変更しない場合の影響: 方式ごとに戻り先と未確認時の扱いが分かれ、有効Session中の再LoginでCartの分離（`FR-CRT-012`）が成り立たない実装や、後から結果を確認した画面で初回LoginのGuest Cartをclearする実装を誘発しうる。
- 影響を受ける可能性がある仕様書: SPEC-020, SPEC-040, SPEC-060, SPEC-110, SPEC-170
- **本書側反映:** §15.0（2項目の追加）。§15.1 / §15.3 の文、Page ID、Route は変更しない。
- **残作業:** なし。`FR-CRT-012` の規則は `UCR-020-001`（`SPEC-020 v2.1.0`）で反映した。`SPEC-040` UF-AUTH-001 / UF-AUTH-003（Precondition: Guest）と UF-AUTH-002（同画面で方式選択・再試行）、`SPEC-060` §6.1 / §7.1（GuestとEmail未確認のSessionの区別）、§11.1.1（各方式は既存 `PG-AUTH-001/002/003` の中で提供）と §13、`SPEC-110` §23.1、`SPEC-170` `TC-STACK-001` / `TC-STACK-005` は確認の結果、変更を要しない。
