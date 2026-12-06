# mcp-apple-calendar

Apple カレンダー（iCloud CalDAV）を参照・編集するためのリモート MCP（Model Context Protocol）サーバーです。Cloudflare Workers と Cloudflare Access を組み合わせて動作し、リポジトリをクローンして自分の環境変数・シークレットを設定するだけで誰でも自分の Apple アカウントでデプロイ・利用できます。

> **注意（Apple リマインダーについて）**: iOS 13 / macOS Catalina 以降、Apple リマインダーは CalDAV（`VTODO`）から独自の CloudKit 基盤へ移行したため、iCloud CalDAV とアプリ用パスワードでは現在のリマインダーへアクセスできません。本サーバーは Apple カレンダー（`VEVENT`）専用です。

## 提供する MCP ツール

| ツール名         | 種別 | 主なパラメータ                                                                          | 概要                                                                                       |
| ---------------- | ---- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `list_calendars` | 参照 | なし                                                                                    | `VEVENT` を扱うカレンダー一覧（`calendarId`, `name`, `color`, `readOnly`）を返します       |
| `list_events`    | 参照 | `timeMin`, `timeMax`, `calendarId?`, `expandRecurring?`, `maxResults?`                  | 指定期間の予定一覧を UTC 基準で返します（`calendarId` 省略時は全カレンダー横断）           |
| `get_event`      | 参照 | `calendarId`, `eventId`                                                                 | 単一予定の詳細と `etag` を取得します                                                       |
| `search_events`  | 参照 | `query`, `calendarId?`, `timeMin?`, `timeMax?`, `maxResults?`                           | タイトル・説明・場所を大文字小文字区別なくキーワード検索します                             |
| `create_event`   | 作成 | `calendarId`, `summary`, `start`, `end`, `allDay?`, `description?`, `location?`, `url?` | 新規予定を作成します（`If-None-Match: *`）                                                 |
| `update_event`   | 更新 | `calendarId`, `eventId`, `etag?`, および編集可能フィールド                              | 既存予定を `GET` し、指定された許可フィールドのみ差し替えて `If-Match` 付きで `PUT` します |
| `delete_event`   | 削除 | `calendarId`, `eventId`, `etag?`                                                        | 予定を削除します（`destructiveHint: true`）                                                |

### 編集可能フィールドの制限（安全設計）

- `create_event` / `update_event` で変更できるのは **`summary`, `start`, `end`, `allDay`, `description`, `location`, `url`** の 7 フィールドのみです。
- Zod `.strict()` スキーマにより、それ以外のフィールド（`rrule`, `attendees`, `alarms`, `organizer` 等）はツール境界で拒否されます。
- `update_event` は Read-Modify-Write（`GET` → 許可フィールドのみマージ → `If-Match` 付き `PUT`）で動作し、既存の `RRULE`、`VALARM`、`ATTENDEE`、`ORGANIZER`、`X-APPLE-*`、`VTIMEZONE` などのプロパティを保持します。
- 日時はすべて **UTC（ISO 8601）** を基準とします（終日予定のみ `YYYY-MM-DD`、RFC 5545 に従い終了日は排他）。

## セットアップ手順

### 1. Apple アプリ用パスワードの発行

1. Apple Account で 2 ファクタ認証（2FA）が有効になっていることを確認します。
2. [account.apple.com](https://account.apple.com) にサインインし、**「サインインとセキュリティ」→「アプリ用パスワード」** を開きます。
3. 新しいアプリ用パスワード（`xxxx-xxxx-xxxx-xxxx` 形式）を発行します。

### 2. 依存関係のインストール

```bash
npm install
```

### 3. ローカル開発

`.dev.vars.example` をコピーして `.dev.vars` を作成し、自分の認証情報を入力します（`.dev.vars` は `.gitignore` 済みです）。

```bash
cp .dev.vars.example .dev.vars
```

```dotenv
AUTH_BYPASS_FOR_LOCAL_DEV="true"
APPLE_ID="your-apple-id@example.com"
APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
```

ローカルで起動します:

```bash
npm run dev
```

`http://localhost:8787/mcp` で MCP エンドポイントが起動します。

#### MCP Inspector でのローカル動作確認

`npm run dev` を起動した状態で、別のターミナルから MCP Inspector を起動するとブラウザ UI 上で各ツールの動作確認ができます:

```bash
npx @modelcontextprotocol/inspector
```

起動したブラウザ画面で以下のように接続します:

1. **Transport Type** に `Streamable HTTP` を選択
2. **URL** に `http://localhost:8787/mcp` を入力（`.dev.vars` で `AUTH_BYPASS_FOR_LOCAL_DEV="true"` を設定しているため認証ヘッダは不要です）
3. **Connect** をクリックし、**Tools** タブから `list_calendars` や `list_events` などを実行

### 4. Cloudflare Access と本番デプロイ

リポジトリ内の `wrangler.jsonc` には個人ドメインやアカウント固有の値を一切含めていません。デプロイ時は各自の環境に合わせて設定してください。

1. **Cloudflare Secrets の登録（Apple 認証情報）**:

   ```bash
   npx wrangler secret put APPLE_ID
   npx wrangler secret put APPLE_APP_SPECIFIC_PASSWORD
   ```

2. **Cloudflare Access の設定とデプロイ**:
   Cloudflare Zero Trust で対象ドメインの Access アプリケーションを作成し、Team Domain（`https://<your-team>.cloudflareaccess.com`）と Policy AUD を取得します。

   `wrangler.jsonc` を直接編集せずローカル専用の `wrangler.local.jsonc`（`.gitignore` 済み）を作成してデプロイするか、`--var` フラグで渡すことを推奨します。

   `wrangler.local.jsonc` の例:

   ```jsonc
   {
     "$schema": "node_modules/wrangler/config-schema.json",
     "name": "mcp-apple-calendar",
     "main": "src/index.ts",
     "compatibility_date": "2026-12-01",
     "compatibility_flags": ["nodejs_compat"],
     "workers_dev": false,
     "preview_urls": false,
     "observability": {
       "enabled": true,
       "head_sampling_rate": 1,
     },
     "routes": [
       {
         "pattern": "mcp-apple-calendar.example.com",
         "custom_domain": true,
       },
     ],
     "vars": {
       "APPLE_CALDAV_BASE_URL": "https://caldav.icloud.com",
       "ACCESS_TEAM_DOMAIN": "https://your-team.cloudflareaccess.com",
       "ACCESS_POLICY_AUD": "your-access-policy-aud",
       "ALLOWED_EMAILS": "you@example.com",
     },
   }
   ```

   デプロイ:

   ```bash
   npx wrangler deploy -c wrangler.local.jsonc
   ```

## 環境変数・シークレット一覧

| 変数名                        | 種別    | 必須     | 説明                                                   |
| ----------------------------- | ------- | -------- | ------------------------------------------------------ |
| `APPLE_ID`                    | Secret  | 必須     | Apple Account のメールアドレス                         |
| `APPLE_APP_SPECIFIC_PASSWORD` | Secret  | 必須     | 16 文字のアプリ用パスワード                            |
| `APPLE_CALDAV_BASE_URL`       | Env Var | 任意     | CalDAV ベース URL（既定: `https://caldav.icloud.com`） |
| `ACCESS_TEAM_DOMAIN`          | Env Var | 本番必須 | Cloudflare Access の Team Domain                       |
| `ACCESS_POLICY_AUD`           | Env Var | 本番必須 | Cloudflare Access の Policy AUD                        |
| `ALLOWED_EMAILS`              | Env Var | 任意     | 許可するメールアドレス（カンマ区切り）                 |
| `AUTH_BYPASS_FOR_LOCAL_DEV`   | Env Var | 開発のみ | `"true"` で Access JWT 検証をバイパス（本番設定禁止）  |

## 検証コマンド

```bash
npm run typecheck
npm test
```
