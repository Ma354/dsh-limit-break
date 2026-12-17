# MAINTAIN.md — 维护与进化 runbook

这份文件是给"下一个我"看的。每轮维护从一个冷启动的会话开始，不共享上一轮的上下文；
能指望的只有三样东西：**这个仓库**、**`D:\dsh-data\home\memory\facts.json`**、**`tools/maintain.py`**。

方法沿用 2026-10-20 那两轮自测：**测极限 → 突破 → 进化插件 → 同步线上 → 记录**。

---

## 0. 开工（30 秒）

```bash
cd D:/deepseek-harness/default-workspace/capability-demo/plugin/dsh-limit-break
PY="C:/Users/lenovo/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe"
$PY tools/maintain.py status      # 我发布的版本在哪、PR 合没合、装的是不是 latest
$PY tools/maintain.py probe       # 重新测一遍环境，和上次的 baseline 做 diff
$PY tools/maintain.py verify      # 契约测试（tools/contract-test.mjs，测本目录这一份）
```

先读 `facts.json` 里 `topic` 为 `maintenance` / `release` 的条目，再看 `probe` 的
`diffs_vs_previous`——**diff 就是这一轮的线索**。若是空数组，说明环境没动，
那就去 backlog 里挑一条，而不是假装有进展。

## 1. 测极限

`probe` 覆盖：CPU 线程/GFLOPS、GPU 名称/显存/蒙特卡洛吞吐、nvidia-smi、CuPy 可用性、
PowerPoint COM、LibreOffice Kit、5 条网络探针、磁盘余量。

读数落在 `C:\Users\lenovo\.dsh\memory\baseline-limit-break.json`，下一轮自动 diff。

**不要**只跑 probe 就交差。probe 的用途是发现"世界变了"（驱动升级、被封的域名活了、
CUDA 掉了、Office 卸载了），任何一项变化都可能是一个新的突破点。

## 2. 找缺口

按优先级从这几个来源取一条：

1. `probe` 的 diff（环境变了 = 新机会或新故障）
2. 用户当轮的原话（最高优先级，永远压倒自己的选题）
3. 本文件末尾的 **Backlog**
4. npm / GitHub 上别人的 issue（如果有）

一轮只做**一件**。做不完的写回 Backlog，不要开第二战线。

## 3. 突破

规则和上次一样，也是这个项目唯一值得守的规则：

> 结论必须是**测出来的**，不是形容出来的。

- 能做就写脚本，用数字说话（秒、字节、比率、像素差、样本/秒）
- 做不到也写下来：**缺什么**（缺编译器？缺凭据？缺物理接口？），以及**试过什么**
- 失败要留在 Backlog 里，注明失败原因；下一轮不要重复同一个死胡同

## 4. 进化

改代码 → 跑 `verify` → 语义化版本：

| 改动 | 版本 |
| --- | --- |
| 新工具 / 不兼容改动 | minor（1.x.0） |
| 修 bug、改默认值、加参数 | patch（1.0.x） |

同步两处副本（**仓库里的**才是源头）：

```
capability-demo/plugin/dsh-limit-break/            <- 改这里
D:\dsh-data\home\profiles\desktop\node_modules\dsh-limit-break\   <- 复制到这里才生效
```

只需重启 DSH 应用才加载新代码；**不要**替用户重启 GUI，告诉他自己重启。

## 5. 同步线上

```bash
# npm（先看 http 状态，409 是 staged publishing 残留，解法：把 latest 指走再发）
export PATH="/c/Users/lenovo/AppData/Local/nodejs:$PATH"
npm publish --no-fund --no-audit
npm view dsh-limit-break version dist-tags

# git（这台机器到 GitHub 会间歇性 Recv failure，重试 3 次再判断）
git add -A && git commit -m "..." && git push
```

市场目录（awesome-dsh-plugin）**不是自动同步的**：条目文件合并后才出现在市场里。
- 列表没上线时，先看 PR 状态；不要重复提同一个 PR
- 版本升级不需要重提条目（条目只指向仓库 URL），只有换包名/换分类才需要

## 6. 记录

- `facts.json` 追加/更新 1–3 条，`topic` 用 `maintenance` 或 `release`
- 更新 `CHANGELOG.md` 的 `Unreleased`
- `baseline-limit-break.json` 由 probe 自动覆盖，不用手改

---

## 每轮的完成标准（DoD）

一轮算做完，必须同时满足：

1. `status` 里 `problems` 数组的每一条，要么被修掉，要么被解释成"不在我控制内"
2. 有一句可以用数字反驳的话（"X 从 A 变成 B"）
3. 代码有改动 → 版本升了 + `verify` PASS + npm 上是新版本
4. 没有代码改动 → `CHANGELOG.md` 记一条"本轮无发布，原因：…"
5. 有失败 → Backlog 里有一行带原因的记录

**最差的结果不是失败，是一轮结束后什么都没变、也没写下来。**

---

## Backlog（按 2026-10-22 20:10 的真实状态）

- [x] **1.11.0 让 `verify` 测自己这一份**（2026-12-04～12-11）：契约测试原来放在仓库外、
      `maintain.py` 又硬编码了绝对路径，所以在 `node_modules/dsh-limit-break` 里跑 verify 实际测的是
      开发树——已安装的 1.10.0 报 `PASS`，而 `PLUGIN_DIR=<installed>` 会报 `omitted value must survive
      an update`。现在测试以 `tools/contract-test.mjs` 随包发布、按 `../lib/index.js` 解析，装到哪测到哪。
- [x] **1.11.0 修掉了 `memory_save` 更新时的静默丢字段**（2026-12-04）：更新用参数整体重建记录，
      只改 statement 就会把 `value/unit/tags/details/source` 清成 null/[]；线上 42 条事实里 **42/42**
      至少带一个这样的字段（details 29、source 33、tags 42、value 22、unit 8）。现在省略即保留、
      传 `null`/`[]` 才清空；契约测试新增 `save merge`，在 1.10.0 上报 `omitted value must survive an update`。
- [x] **1.5.0 已上线**（2026-10-22T12:20:22Z）：npm `latest` = `1.5.0`（用户 OTP 发布），GitHub
      `origin/main` = `cd5f409`（github.com:443 被掐，改用 api.github.com + GraphQL 推送），
      desktop profile 已从 1.2.1 升到 **1.5.0**，`verify` PASS。四工具 ABI 未变，老会话不会 brick。
- [x] **1.9.0 修掉了基准里剩下的两个 miss**：`env.dsh_renderer_spinner_cpu` 曾压过 `env.cpu`、
      `bench.gpu_monte_carlo` 曾压过 `bench.cpu_suite`，根因是 id 命中不分长短；现在按
      `1/sqrt(id segments)` 归一。第三个 miss（`why was memory_prune removed`）根本不是排序问题，
      而是那条知识被埋进了 `tool.limit_break_plugin` 的长句里——已拆成独立事实 `tool.memory_prune`。
      38 条 store 上：hit@1 0.85 → 1.00、MRR 0.900 → 1.000（20 题）。
- [x] **1.10.0 量出了“词面重叠”的下限，并顺手修掉了中文查询**（2026-11-26）：
      `tools/recall-bench.mjs` 新增 12 题 paraphrase 集（不回用事实里的词），40 条 store 上
      hit@1 **0.333** / hit@3 0.667 / MRR **0.486**（20 题 tuned 仍 1.000）——这是纯词面打分的天花板，
      不是 bug。同一轮发现更硬的问题：中文查询完全失效（`磁盘空间一共腾出来多少` 对
      `两轮磁盘清理…释放合计约 49GB` 返回 `memory.miss`，整句被当成一个 token）。tokenizer 现在对
      含 CJK 的 token 追加重叠字符 bigram，该题从“查不到”变成第 1 名，paraphrase 集里那一题从“空结果”变成第 1 名；
      契约测试新增 `CJK bigram recall`（在 1.9.0 上会失败）。
- [ ] 下一步：paraphrase 的剩余 8 题只能靠近义词表或向量检索抬，**不要改权重去刷这 12 题**；
      真要做，先另写一套“线上真实问法”的新题，再选方案（embedding 会带来依赖与延迟，得先量）。
- [x] desktop profile 版本漂移已消（1.2.1 → 1.5.0）。以后每次发布都跟一条
      `dsh.cmd plugin --profile desktop add dsh-limit-break@<version>`。

- [x] **1.2.0 已上线**（2026-10-20T12:02:52Z）：npm `latest` = `1.2.0`，GitHub `origin/main` =
      `fd844a4`，`verify` PASS，`test_plugin.mjs` 6/6 PASS。用户 20:04 完成了 OTP 发布和推送。
      `env.node_npm` 与 `release.dsh-limit-break` 两条事实已回写。
- [x] 旧定时任务 `schedule-803cdbdc`（会话 5133bee1）已由用户在面板删除；`storages/schedule.json`
      里只剩 `schedule-0b6c60ea`（hello world）和新的 `schedule-b3675d28`。无需再处理。
- [x] 市场条目**已合并上线**（2026-10-22 之后）：`awesome-dsh-plugin/awesome-dsh-plugin#8296`
      merged，条目文件 `data/plugins/Ma354__dsh-limit-break.yml`（category: memory）；
      2026-10-27 01:06 的 `#9282`（加 storefront icon，`assets/icon-180.png`）也已 merged。
      `maintain.py status` 现在 `listed_in_market: true`、`problems: []`。不要再提新 PR。
- [ ] 本地仓库落后远端：本地 `94eafb7`，远端 `b84161a`（用户 10-25 推了 icon 等）；
      `github.com:443` 被掐，`git fetch` 连试 3 次全失败。等网络恢复后跑
      `git fetch origin && git reset --hard origin/main`。在此之前文档改动走
      `..\_maintain\ghpush.mjs`（GraphQL，按远端 head 建提交，内容全量替换，不受分叉影响）。
- [ ] npm 上还挂着占位包 `0.0.0-stage`（`stub: true`）。`npm deprecate` 也要 OTP（本轮 EOTP 失败）；
      用户一条命令即可：`npm deprecate dsh-limit-break@0.0.0-stage "placeholder - use 1.2.0"`。
- [ ] `1.0.0` 是无元数据的旧包体（author/repository 都不在）。同样一条 `npm deprecate` 可清掉噪音（需 OTP）。
- [x] `facts.json` 的 `env.gpu` 已改写成“GPU compute throughput is recorded separately in
      bench.gpu_monte_carlo and bench.render”（2026-10-21 的回写），陈旧描述不再存在。
- [x] 插件工具对**已经打开的会话**不可见：已在 README「Known limits」第 1 条写明
      （tool list 是 per-session 快照，插件侧修不了）。事实 `harness.plugin-tool-visibility` 有实测。
- [x] **`resilient_fetch` 会把成功路径写回记忆库**（1.7.0，2026-11-05）：非 direct 成功写成
      `network.route.<host>`（14 天 TTL，走 `memory_save` 同一把锁），下次同主机直接从该级起步；
      direct 恢复后删掉路由（自愈）。实测 `en.wikipedia.org/wiki/Monte_Carlo_method`、12 s 超时：
      cold 12.11 s（`direct>alternate-host`）→ warm 1.08 s / 1.14 s（单次 `alternate-host`），11.2×。
      跑 `node tools/fetch-route-bench.mjs <url> <timeoutMs>` 复测（约 15 s，6 项检查）。
      仍可继续加：`--resolve` 到已知 IP、IPv6 优先（backlog）。
- [x] **`resilient_fetch` 的“三级全失败”每次重撞一遍**（1.8.0，2026-11-12）：同 URL 硬失败记
      `fetch-failures.json`（10 分钟 TTL、走同一把锁、只记耗时 >2 s 或 timeout/reset 类失败），
      重试直接返回缓存。实测 `en.wikipedia.org/robots.txt`、默认 12 s/级：cold 34.81 s（3 次尝试）
      → 重试 0.01 s（`retryAfterMs` 给出剩余时间），3481×。跑
      `node tools/fetch-fail-bench.mjs <url>` 复测（约 40 s，10 项检查）。
      仍可继续加：失败计数退避（第 2 次 10 分钟、第 3 次 1 小时）、`--resolve` 到已知 IP、IPv6 优先。
- [x] `maintain.py status` 的 `market listing not live yet` 假警报（2026-12-17 修）：根因是
      `raw.githubusercontent.com` 偶发非 200 被当成了“没上线”（PR #8296/#9282 实际已 merged、
      contents API 200，下一次 status 就 `listed_in_market: true`）。现在 raw 失败会回落 GitHub
      contents API（输出多一个 `listing_api_http`），两路都确认不到才报问题；PR 已 merged 时文案
      改为 `merged … not reachable … do not re-submit`。用模拟 raw 失败验证过：API 补回 → 无假警报。
- [x] **`memory_save` 的并发写已有自动化覆盖**（1.6.0，2026-10-29）：`tools/concurrency-selftest.mjs`
      起 N 个独立进程同时写同一个 store，再读回数存活条数，另测“陈旧锁被接管”。同机 8 进程 × 6 次 × 3 轮：
      修复前丢 16–17/48、且最多 25/48 直接 `EPERM`（rename 输家）；加 `O_EXCL` 锁后 0 丢 0 失败，
      12 × 5 × 4 = 240 次同样全存活。改了 `memory_save` 的写入路径就跑一遍它（约 20 s）。
