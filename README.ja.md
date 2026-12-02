> 日本語訳です。原文は README.md を参照してください。

<p align="center"><img src="./assets/teaser.webp" alt="Claw Orchestrator: one runtime over Claude Code, Codex, Antigravity, Grok Build, Cursor, OpenCode, ACP and A2A agents, where agents on different engines work together inside one task" width="100%"></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg">
    <img src="./assets/logo.svg" alt="Claw Orchestrator" width="420">
  </picture>
</p>

<h3 align="center">コーディングエージェント CLI のための統合ランタイム</h3>

<p align="center">
  📦 <a href="https://www.npmjs.com/package/@enderfga/claw-orchestrator">npm</a> •
  📖 <a href="./skills/references/getting-started.md">Documentation</a> •
  📰 <a href="https://enderfga.cn/blog/clawo/">Blog</a> •
  📝 <a href="./CHANGELOG.md">Changelog</a> •
  📚 <a href="#citation">Citation</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@enderfga/claw-orchestrator"><img src="https://img.shields.io/npm/v/@enderfga/claw-orchestrator.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@enderfga/claw-orchestrator"><img src="https://img.shields.io/npm/dm/@enderfga/claw-orchestrator.svg" alt="npm downloads"></a>
  <a href="https://github.com/Enderfga/claw-orchestrator/actions/workflows/ci.yml"><img src="https://github.com/Enderfga/claw-orchestrator/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT"></a>
</p>

**Claw Orchestrator** は、Claude Code、Codex、Antigravity、Grok Build、Cursor、OpenCode、あらゆる
[Agent Client Protocol](https://agentclientprotocol.com) エージェント、およびあらゆるリモート [A2A](https://a2a-protocol.org) エージェントを、
1つの API の背後にある永続セッションとして実行します。異なるエンジン上のエージェントが1つのタスクの中で協働します。エージェントが
自ら他のエンジンへ作業を引き渡したり、あるモデルが計画を立て、別のエンジンが作業を行ったり、あるエンジンが利用上限に達したときに
セッションが別のエンジン上で継続したりします。すべてはヘッドレスで、1つのコマンドから最後まで実行されます。実行が完了したとみなされるのは、
エージェント自身が書いたものではないチェックに合格したときだけであり、すべてのエンジンにおけるすべてのターンが、そのモデル、トークン、
コスト、および実行に使われた CLI のバージョンとともに記録されます。

## ニュース

- **[2026-12]** Claw Orchestrator 上に構築された Agent2Figure が AAAI 2027 に採択されました。
- **[2026-12]** v8.1.0: あらゆるエンジンでのスウォーム — コーディネーターが、1つのボード上で作業し対話するあらゆるエンジンのワーカーを追加します（`clawo swarm`）。
- **[2026-11]** v8.0.0: エージェントが自ら他のエンジンへ作業を引き渡し（`delegation`）、あるモデルが計画を立て、別のエンジンが作業を行い（`executor`）、利用上限に達したときにセッションが別のエンジン上で継続します（[blog](https://enderfga.cn/blog/clawo/)）。
- **[2026-11]** v7.22.0: Claude セッションが、ある Claude アカウントが利用上限に達したときに複数の Claude アカウント間でローテーションします。
- **[2026-10]** v7.14.0: あらゆる Agent Client Protocol エージェントがセッションとして実行されます（`engine: 'acp'`）。
- **[2026-10]** v7.13.0: `clawo goal` が Codex の `/goal` を数時間にわたって実行し続け、結果をチェックします。
- **[2026-10]** [ResearchBoost-Agent](https://github.com/DAGroup-PKU/ResearchBoost-Agent) は、その goal モードを Claw Orchestrator 上で実行しています。

## ハイライト

- 🐝 **あらゆるエンジンでのスウォーム**: あらゆるエンジン上のコーディネーターが、あらゆるエンジンのワーカーを追加し、それらが1つのタスクに取り組み、
  1つのボード上で対話します。clawo は各ワーカーへ、それを名指しした投稿を渡してターンを開始し、作成者に専用の worktree を与えて
  そのブランチを取り込むため、独自のスウォームを持たないエンジンも参加できます（`swarm`、`clawo swarm`）
  （[ガイド](./skills/references/sessions.md#swarm)）。
- 🤝 **エンジンをまたいで働くエージェント**: エージェントはターンの途中で他のエンジン上のエージェントを起動し、
  それらにタスクを与え、完了を待ち、停止させることができます（セッションの権限と予算の範囲内で。`delegation`）。1つのモデルが
  あなたと対話して計画を立て、別のエンジン上の executor が作業を行います。たとえば Gemini が Codex のために計画を立てるような形です
  （`executor`）。利用上限で拒否されたセッションや goal は、その会話を引き継いで次のエンジン上で継続し
  （`fallbackEngines`）、`session_handoff` はリクエストに応じてセッションを移動します（[ガイド](./skills/references/sessions.md#delegation)）。
- 🔀 **すべてのエンジンを、同じやり方で**: CLI フラグは1セットだけです（`--codex`、`--agy`、…。デフォルトのエンジンは
  `clawo config` で一度設定します）。構造化出力、コンパクション、サイドクエスチョン、プランモードはすべてのエンジンで使え、エンジン自体にその機能がない場合は clawo が担います
  （どれが対応するかは `clawo capabilities` が示します）。MCP サーバーは1つのセッションに対してだけ与えられ、ユーザーの MCP 設定に書き込まれることは決してありません。そして各エンジン独自のコマンド、スキル、goal ループも使えます
  （[ガイド](./skills/references/multi-engine.md)）。
- 🧱 **書き込みを行うセッションは順番に実行**: 1つのリポジトリへ書き込むセッションは、マシン上のすべての clawo プロセスをまたいで順番に実行されます。読み取り専用のセッションと、別々の worktree は並行して実行されます
  （[ガイド](./skills/references/sessions.md#workspace-turns)）。
- ✅ **エージェントが書けない判定**: ランタイムが実行する受け入れ契約（コマンド、HTTP プローブ、スクリーンショット、diff ポリシー、ファイル
  アサーション、およびベースコミットに対して測定されたメトリクス）です。実行は `verified`、`refuted`、または
  `unverified` のいずれかで終わり、その契約が実行するテストやベンチマークを編集すると `refuted` になります
  （[ガイド](./skills/references/verification.md); [5つのエンジンで1つのバグ](./examples/verification-demo/)）。
- 💾 **数時間実行され、クラッシュにも耐える**: ワークフローはチェックポイント保存され、再開、リトライ、タイムアウト、キャンセル、steer が可能です。
  `clawo goal` は、任意のエンジン上で、1つのエージェントを目標に向けて無人で働かせ続けます
  （[ガイド](./skills/references/workflow.md)）。
- 🧾 **既知のコストと来歴**: エンジンをまたいだターンごとの台帳が1つあります（`clawo runs`）。各行には clawo のバージョンと
  エンジン CLI のバージョンが含まれます。`maxBudgetUsd` の上限は、委任ツリー全体にわたって、ランタイムがすべてのエンジンに対して強制します
  （[ガイド](./skills/references/observability.md)）。
- 🔌 **あなたのツールに適合**: CLI、MCP サーバー、エディタ向けの ACP エージェント、A2A エージェント、OpenAI 互換エンドポイント、
  TypeScript SDK、そして OpenClaw プラグイン（[実行方法](#ways-to-run)）。

claude-squad、Conductor、Vibe Kanban は、worktree の中でエージェントを並べて実行するためのインターフェースです。Claude Code の
subagents や Codex の並列試行は、1つのベンダーの中にとどまります。Claw Orchestrator はその下にあるヘッドレスなランタイムです。
1つの API の背後に複数のベンダー、1つのタスクの中に異なるベンダーのエージェント、永続的なワークフロー、そしてエージェントが編集できない検証ステップを備えます。これらは一緒に使うこともできます。

## クイックスタート

Node 22+ と、インストールおよびログイン済みのエンジン CLI が少なくとも1つ必要です（`claude`、`codex`、`agy`、`grok`、または `opencode`）。

```bash
npm install -g @enderfga/claw-orchestrator
clawo serve &    # local runtime + dashboard on 127.0.0.1:18796
```

```bash
clawo solve "The test fails. Fix price.js." --codex \
  --check "npm test" --check "node ../holdout/price.spec.mjs" --wait
clawo verify <runId>    # each check, why it failed, the files that changed
clawo runs --since 1h   # every turn on every engine: model, tokens, cost, verdict
```

```bash
clawo session-start web --agy -m gemini-4-neon-high --executor codex   # Gemini plans and talks, Codex works
clawo session-start lead --claude --delegation --fallback-engines codex
clawo session-send lead "Split the migration across Codex and Antigravity, then review their changes" --stream
```

```bash
clawo fanout "How would you speed up this test suite?" --engines claude,codex,grok --synthesize --wait
clawo goal --objective-file GOAL.md --check "npm run bench:check" --check-timeout 120 --wait
```

サーバーはアクセストークンを `~/.openclaw/server-token` に書き込み、CLI はそこからそれを読み取ります。ブラウザで一度サインインするには、`http://127.0.0.1:18796/login?token=<token>&redirect=/dash` を開いてください。このトークンは完全な制御権を与えます。
サーバーのユーザーとしてコマンドを実行することも含まれるため、秘密にしてください。サーバーを localhost の外に公開する前に
[セキュリティモデル](./skills/references/getting-started.md#security-model) を参照してください。

- 🧪 **受け入れ契約と証拠バンドル**（[ガイド](./skills/references/verification.md)）
- 🔁 **ワークフロー、再開、goal ノード**（[ガイド](./skills/references/workflow.md)）
- 🖥️ **すべての CLI コマンド**（[ガイド](./skills/references/cli.md)）
- 🧰 **全86ツール**（[ガイド](./skills/references/tools.md)）

## 実行方法

|                                | 対象                                                                                      | ここから開始                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| **CLI とダッシュボード**          | ターミナルとスクリプト                                                                    | `clawo serve`、次に [`cli.md`](./skills/references/cli.md)                                           |
| **MCP サーバー**                 | Claude Code, Claude Desktop, Cursor, Cline, Continue, Zed, Windsurf, Goose, Hermes Agent | `claude mcp add clawo -- clawo-mcp`、次に [`mcp.md`](./skills/references/mcp.md)                     |
| **ACP エージェント**                  | Zed, JetBrains, Neovim, Emacs, the VS Code ACP extension, dsh                            | `clawo acp`、次に [`acp.md`](./skills/references/acp.md)                                             |
| **OpenAI 互換エンドポイント** | 呼び出し側を変更しない、あらゆる OpenAI SDK クライアントまたは webchat                            | `POST /v1/chat/completions` ([`openai-compat.md`](./skills/references/openai-compat.md))             |
| **A2A エージェント**                  | あらゆる A2A 1.0 クライアントまたはエージェント                                                              | `clawo serve`、Agent Card は `/.well-known/agent-card.json` ([`a2a.md`](./skills/references/a2a.md)) |
| **TypeScript SDK**             | ランタイムを自前のサービスに組み込む                                                | `import { SessionManager } from '@enderfga/claw-orchestrator'` （下記）                               |
| **OpenClaw プラグイン**            | すべての OpenClaw エージェントが全86ツールを使えるようになる                                                   | `curl -fsSL https://raw.githubusercontent.com/Enderfga/claw-orchestrator/main/install.sh \| bash`    |

```ts
import { SessionManager } from '@enderfga/claw-orchestrator';

const manager = new SessionManager();
await manager.startSession({ name: 'fix-tests', engine: 'claude', cwd: '/project' });
const result = await manager.sendMessage('fix-tests', 'Fix the failing tests');
```

MCP ホストからは、テンプレート `solve`、タスク、そして
`{"checks":[{"type":"command","cmd":"npm","args":["test"]}]}` のような契約を指定して `workflow_start` をリクエストしてください。ACP エディタでは、モデルセレクターが
エンジンごとにグループ化されているため、1つのドロップダウンでセッションの途中に Claude、Codex、Antigravity、Grok のモデルを切り替えられます。

## エンジン互換性

| エンジン      | CLI            | テスト済みバージョン                                                                            |
| ----------- | -------------- | ----------------------------------------------------------------------------------------- |
| Claude Code | `claude`       | 2.1.333                                                                                   |
| Codex       | `codex`        | 0.172.0                                                                                   |
| Antigravity | `agy`          | 1.5.21                                                                                    |
| Grok Build  | `grok`         | 1.0.97                                                                                    |
| Cursor      | `cursor-agent` | 2026.12.01                                                                                |
| OpenCode    | `opencode`     | 1.19.6, 2.4.2                                                                             |
| ACP agent   | any            | Kimi Code 2.3.1, dsh 0.2.1-rc.2, Grok Build 1.0.97, Cursor 2026.12.01, Antigravity 1.5.21 |
| Custom CLI  | any            | —                                                                                         |
| A2A agent   | any            | A2A 1.0, JSON-RPC binding (`@a2a-js/sdk` 1.3.0 and its samples)                           |

stdio 上で Agent Client Protocol を提供するエージェントは
[`engine: 'acp'`](./skills/references/multi-engine.md#acp-agents-engine-acp) として実行されます。サブプロセスとして実行されるその他のあらゆるコーディング CLI は、[カスタムエンジン](./skills/references/multi-engine.md#custom-engine-engine-custom) として接続できます。

<details>
<summary><b>この表が最新の状態に保たれる仕組み</b></summary>

上記のバージョンは、週次スイープが最後に実行したものです。`scripts/sweep.ts` は、各コアエンジンのインストール済み、
ピン留め済み、および上流のバージョンを測定し、ラッパーが渡すフラグをバイナリの `--help` と比較し、Claude Code
と Cursor については、それら自身の JavaScript が宣言するオプション（隠しオプションを含む）とも比較し、各エンジンの組み込み
スラッシュコマンド（Codex についてはその app-server メソッド）を列挙して、列挙されたすべての名前を記録済みの判断に照らして保持し、1回のライブターンを
**実際のラッパークラス経由で**実行し、セッションオプションがユーザーのエンジン設定を書き換えないことをスクラッチコピー上で確認し、
ACP および MCP のエントリポイントをスモークテストし、`src/models.ts` を OpenAI、Anthropic、xAI の
公開価格表と照合します。モデルがそのいずれかを判定することはないため、ラッパーが壊れていると報告するチェックが、ラッパーと同じ失敗モードを共有することはありません。

`scripts/sweep-workflow.json` は、同じスクリプトを、このプロジェクト自身のカーネル上での永続的な実行としてラップします。verifier → router
→ `sweep/<date>` ブランチ上で整合案を起草するエージェント → 人間によるゲート、という流れです。人間がレビューしてマージします。
オーケストレータが無人で自らのコードを編集することはありません。

</details>

## 全機能

| 機能                   | 概要                                                                                                                                                                                                             | リファレンス                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| **永続セッション**      | リクエストをまたいで存続する長命なエージェント。コンテキスト、ツール、モデル、worktree を制御できます。                                                                                                                            | [`sessions.md`](./skills/references/sessions.md)                                             |
| **マルチエンジン・ランタイム**     | 上記のエンジン、あらゆる ACP エージェント、カスタム CLI に対する1つのインターフェースと1セットの CLI フラグ。設定可能なデフォルトエンジン。                                                                                            | [`multi-engine.md`](./skills/references/multi-engine.md)                                     |
| **セッションハンドオフ**          | ライブの会話を、同じワークスペース内の別のエンジンまたはモデルへ移動します。古いセッションは実行を続けます。                                                                                                               | [`sessions.md`](./skills/references/sessions.md)                                             |
| **エンジン機能**          | 各エンジン独自のコマンドとスキル、クォータ、サイドクエスチョン、巻き戻し、送信ごとのモデル、ライブのモデル切り替え、そして独自の goal ループ（`session_command`、`engine_quota`、`session_aside`、`session_rewind`、`nativeGoal`）。 | [`sessions.md`](./skills/references/sessions.md#engine-commands)                             |
| **オーケストレーションされたセッション**    | 1つのモデルが計画を立てあなたと対話し、別のエンジンが作業を行います。agy 上の Gemini が Codex のために計画を立てる、Claude Code が Codex のために計画を立てるなど、あらゆるペアが可能です（`executor`）。                                                                        | [`sessions.md`](./skills/references/sessions.md#orchestrated-sessions)                       |
| **委任**               | エージェントがターンの途中で自ら他のエンジンへ作業を引き渡します。エージェントを起動し、タスクを与え、待ち、停止させます（セッションの権限と予算の範囲内で。`delegation`）。                                             | [`sessions.md`](./skills/references/sessions.md#delegation)                                  |
| **スウォーム**                    | あらゆるエンジン上のコーディネーターが、あらゆるエンジンのワーカーを1つのボード上に追加します。clawo は各投稿を、それが名指しするメンバーへ運び、作成者に worktree を与えてそのブランチを取り込みます（`swarm`、`clawo swarm`）。                        | [`sessions.md`](./skills/references/sessions.md#swarm)                                       |
| **エンジンのフェイルオーバー**          | 利用上限に達したセッションや goal は、会話を引き継いで、`fallbackEngines` の次のエンジン上で継続します。                                                                                           | [`sessions.md`](./skills/references/sessions.md#going-on-on-another-engine-at-a-usage-limit) |
| **セッションごとの MCP サーバー**  | Claude Code、Codex、Cursor、OpenCode、ACP エージェントに対する `mcpServers`。1つのセッションに対してだけ与えられ、ユーザーの MCP 設定に書き込まれることは決してありません。                                                                                 | [`sessions.md`](./skills/references/sessions.md#mcp-servers)                                 |
| **ワークスペースの順番**          | 1つのリポジトリ内の書き込みセッションは、プロセスをまたいで順番に実行されます。読み取り専用のセッションと別々の worktree は並行して実行されます。                                                                                                | [`sessions.md`](./skills/references/sessions.md#workspace-turns)                             |
| **どこでも同じ機能** | 構造化出力、コンパクション、サイドクエスチョン、プランモードはすべてのエンジンで使え、エンジン自体にその機能がない場合は clawo が担います。どれが対応するかは `clawo capabilities` が示します。                                                                    | [`tools.md`](./skills/references/tools.md)                                                   |
| **ライブストリーミング**           | ターンのテキストとツール呼び出しを、発生したそのままに。HTTP 上の SSE、`clawo session-send --stream`、MCP の進捗、ACP のツール更新。                                                                                                 | [`sessions.md`](./skills/references/sessions.md#streaming-a-turn)                            |
| **A2A、双方向**           | `clawo serve` は A2A 1.0 エージェントであり（`/.well-known/agent-card.json`、`/a2a` での JSON-RPC）、あらゆる A2A エージェントがエンジンとして実行されます（`--a2a <url>`）。                                                                             | [`a2a.md`](./skills/references/a2a.md)                                                       |
| **Claude アカウント**          | 複数の Claude アカウント、キー、またはゲートウェイ。セッションは利用上限に達したときに次のアカウントへ移動し、会話を保持します。                                                                                                | [`multi-engine.md`](./skills/references/multi-engine.md#claude-accounts-and-rotation)        |
| **検証プレーン**       | ランタイム自身が実行する受け入れ契約。ベースコミットに対するメトリクスを含み、ディスク上に証拠バンドルを残します。                                                                                                 | [`verification.md`](./skills/references/verification.md)                                     |
| **永続的な実行カーネル**       | `agent`、`goal`、`fanout`、`council`、`verifier`、`human_gate`、`router` などに対する宣言的ワークフロー。チェックポイント保存されます。                                                                                              | [`workflow.md`](./skills/references/workflow.md)                                             |
| **ファンアウト**                  | 1つのタスクを N 個のエンジン／モデルエージェントに並行して分散し、任意で統合パスを行います。                                                                                                                                      | [`tools.md`](./skills/references/tools.md)                                                   |
| **チームフォーラム**               | あらゆるモードのエージェント — fan-out、council、autoloop、ultraplan/ultrareview、ワークフローノード、セッション — が、その実行のフォーラム上で対話します。ユーザーの steer とランタイムのメッセージもそこへ送られ、それぞれ誰が書いたかが明示されます。 | [`workflow.md`](./skills/references/workflow.md)                                             |
| **Council**                  | 隔離された git worktree 内の並行エージェントが、合意に達するまで投票します。                                                                                                                                            | [`council.md`](./skills/references/council.md)                                               |
| **Autoloop**                 | ワークスペース上で反復する Planner、Coder、Reviewer。それぞれが独自のエンジンとモデルを持ちます。あなたは Planner とチャットします。                                                                                                   | [`autoloop.md`](./skills/references/autoloop.md)                                             |
| **Ultraapp**                 | 短い構造化インタビューを、`localhost:19000/forge/<slug>/` にデプロイされた Web アプリへ変換します。                                                                                                                          | [`ultraapp.md`](./skills/references/ultraapp.md)                                             |
| **ultracode**                | `session_start({ ultracode: true })` により、Claude が subagents の動的ワークフローをオーケストレーションできるようになります。                                                                                                                            | [`tools.md`](./skills/references/tools.md)                                                   |
| **実行台帳、支出上限**   | すべてのターンとすべてのワークフロー実行が JSONL 台帳に記録されます（`clawo runs`、`--by model`）。セッションごと、または実行ごとの `maxBudgetUsd`。                                                                                                 | [`observability.md`](./skills/references/observability.md)                                   |
| **OpenAI 互換プロキシ**  | `POST /v1/chat/completions` が、モデル名が選択するエンジン上の永続セッションへルーティングされ、OpenAI の形式でストリーミングして返されます。                                                                                           | [`openai-compat.md`](./skills/references/openai-compat.md)                                   |
| **ダッシュボード**                | ライフサイクル制御とライブイベントストリームを備えた Autoloop、Council、Forge のタブと、永続的なワークフロー実行の Runs タブ。                                                                                                | [`dashboard.md`](./skills/references/dashboard.md)                                           |

## Claw Orchestrator 上に構築されたもの

- [ResearchBoost-Agent](https://github.com/DAGroup-PKU/ResearchBoost-Agent): AI の学習コードをプロファイリング、
  最適化、検証する自律エージェント。その長時間の goal-mode 実行は `clawo goal` を使います
  （[blog](https://ydove0324.github.io/hx_resume/blog/researchboost/)）。
- Agent2Figure: ジオメトリのコンパイルにより編集可能なベクターへ変換する、証拠に基づく科学図の生成。
  AAAI 2027。
- [Declare, Compile, Look](https://openreview.net/forum?id=Romd50Ce0w): vision-in-the-loop の修復を備えた、座標フリーのレイアウト生成。
  ECCV 2026 Workshop on Multimodal Digital Agents（talk）。

Claw Orchestrator をプロジェクトや論文で使っていますか？ここへ追加するための pull request を開いてください。

## 引用

Claw Orchestrator があなたの研究に役立った場合は、その
[テクニカルレポート](https://doi.org/10.5281/zenodo.23874036) を引用してください。

```bibtex
@techreport{fang2026claworchestrator,
  title     = {Claw Orchestrator: A Unified Runtime for Coding Agent CLIs},
  author    = {Fang, Guian},
  year      = {2026},
  publisher = {Zenodo},
  doi       = {10.5281/zenodo.23874036},
  url       = {https://doi.org/10.5281/zenodo.23874036}
}
```

Claw Orchestrator 上に構築された研究:

```bibtex
@misc{researchboost2026infra,
  author = {{ResearchBoost Team}},
  title  = {{ResearchBoost}: {RSI} starts with Infra},
  year   = {2026},
  url    = {https://ydove0324.github.io/hx_resume/blog/researchboost/}
}

@inproceedings{fang2027agent2figure,
  title     = {Agent2Figure: Evidence-Grounded Scientific Figure Generation via Geometry Compilation to Editable Vector},
  author    = {Fang, Guian and Liu, Mengsha},
  booktitle = {Proceedings of the AAAI Conference on Artificial Intelligence},
  year      = {2027},
  note      = {To appear}
}

@inproceedings{fang2026declare,
  title     = {Declare, Compile, Look: Coordinate-Free Layout Generation with Vision-in-the-Loop Repair},
  author    = {Fang, Guian and Liu, Mengsha and Shou, Mike Zheng},
  booktitle = {ECCV 2026 Multimodal Digital Agents Workshop},
  year      = {2026},
  url       = {https://openreview.net/forum?id=Romd50Ce0w}
}
```

## コントリビューション

[`CONTRIBUTING.md`](./CONTRIBUTING.md) を参照してください。提出前に `npm run build && npm run lint && npm run format:check && npm run test`
を実行してください。

## ライセンス

MIT。[`LICENSE`](./LICENSE) を参照してください。
