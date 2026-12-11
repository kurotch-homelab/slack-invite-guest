# Slack Enterprise Grid のゲスト招待

ゲストの招待を許可されたメンバーが対象ワークスペース内の公開チャンネルで `/invite-guest @guest` を実行すると、そのチャンネルに既存のマルチチャンネルゲストを追加します。チャンネルの事前登録は不要です。受付と結果は実行者だけに表示されます。

## Slack アプリの設定

1. コマンド用アプリを [manifest.yaml](manifest.yaml) から作成します。`url` を実際の HTTPS エンドポイントに置き換え、対象ワークスペースにインストールします。`should_escape: true` により、Slack がメンションをユーザー ID に変換します。
2. コマンド用アプリの Signing Secret と Bot User OAuth Token を取得します。Bot は `commands`、`users:read`、`channels:read`、`usergroups:read` を使用します。
3. 招待専用に別の Slack アプリを作成し、User Token Scope に `admin.conversations:write` を追加します。チャンネル管理ロールで公開・非公開チャンネルを管理できる組織管理者またはオーナーが、OAuth v2 で Enterprise 組織全体にインストールし、ユーザートークンを取得します。このトークンを使用する処理は、認可後の招待 API 呼び出しに限定しています。[Slack の管理 API 導入手順](https://docs.slack.dev/reference/methods/admin.conversations.invite/)

## ゲスト別の許可設定

[policy.example.json](policy.example.json) を `policy.json` にコピーして実際の ID に置き換えます。管理者だけが書き込めるようにし、変更後にサービスを再起動します。

| 項目 | 指定する内容 |
| --- | --- |
| `enterpriseId` / `teamId` | 利用する組織とワークスペースの ID |
| `guests` のキー | 招待対象のゲストのユーザー ID |
| `actorIds` | このゲストを招待できる実行者のユーザー ID |
| `groupIds` | このゲストを招待できるユーザーグループの ID |

各ゲストに 2 つの配列を指定します。個人またはグループの片方だけを使う場合、もう一方は `[]` にします。例では `U012STAFF` または `S012SUPPORT` の現メンバーが、`U012GUEST` をコマンド実行先の公開チャンネルに招待できます。グループ経由の認可では毎回 Slack に所属を照会します。

旧設定に `channelIds` が残っているとサービスは起動しません。移行時は、下記の条件を満たすすべてのチャンネルで招待を許可できるかゲストごとに確認し、各ゲストの設定から `channelIds` を削除してください。

実行者は有効な通常メンバー、対象者は同じワークスペースの有効なマルチチャンネルゲストに限定します。非公開、アーカイブ済み、DM、Slack Connect 接続中・接続待ちのチャンネルへの招待は拒否します。確認に必要な情報が欠けている場合や照会が失敗した場合も招待処理を打ち切ります。

## 起動とテスト

Node.js 24.2 以降を使用します。外部パッケージのインストールは不要です。サービスの環境変数またはローカルの `.env` に次の値を設定します。

```dotenv
SLACK_SIGNING_SECRET=replace-with-signing-secret
SLACK_BOT_TOKEN=xoxb-replace-with-workspace-bot-token
SLACK_ADMIN_TOKEN=xoxp-replace-with-org-admin-user-token
POLICY_FILE=policy.json
PORT=3000
```

```sh
node --env-file=.env server.mjs
```

ホストの環境変数を使う場合は `node server.mjs` で起動します。HTTPS リバースプロキシから `127.0.0.1:3000/slack/commands` に POST を転送し、署名ヘッダーと本文のバイト列を保持してください。サーバーは署名と 5 分以内のタイムスタンプを検証して受付を返し、その後に Slack 照会と結果通知を行います。[Slack のリクエスト署名](https://docs.slack.dev/authentication/verifying-requests-from-slack/)

```sh
node --test invite.test.mjs
```

テストでは Slack API と結果通知をモックし、HTTP 受付はループバックで検証します。常時稼働する単一プロセスを想定しています。受付後にプロセスが終了すると処理や通知が中断するため、結果が届かない場合は参加者を確認してください。同じ署名の再送を抑止する記録はメモリ上に保持します。
