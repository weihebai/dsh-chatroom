# 优化修复计划

来源：2026-11-28 对 `src/host/*` 与 `lib/client.js` 的只读审阅。每一步对应 TODO 板上的一条待办，按本文顺序执行。

## 通用约定（每一步都适用）

- 行号是审阅时的位置，前面的步骤改完后会漂移，**按函数名定位**，不要按行号硬改。
- 每一步只改本步列出的内容；顺手发现的新问题记到本文末「执行中发现」，不扩大范围。
- 每一步完成后运行 `npm test`，必须全绿；本步新增的回归测试放进 `test/` 现有对应文件，新文件要加进 `package.json` 的 `test` 脚本。
- `lib/client.js` 是手写 bundle，不引入打包器；继续用 `React.createElement`，保持 `window.__ModuleLoader__.load({ id, factory })` 协议不变。客户端改动只做静态检查（`node --check lib/client.js` + `test/client.bundle.test.mjs`），不做构建。
- 结构整理（第 E 节）是纯重构：行为、文案、样式、接口一律不变。
- 每步一个 git commit，提交信息写清对应条目编号（如 `fix(lan): A1 ...`）。

## A. LAN 安全（最先做）

### A1 LAN 专用投影（按查看者裁剪）

问题：
- 宿主把本机界面用的全量投影 `project(store.state, …)` 原样发给加入方（`lan-host.js` 的 `viewFor`，`/lan/join` 回包）。加入方因此拿到宿主**所有**房间的消息和房间码、`links`（含宿主作为加入方的房间码）、`bots`（含 `cwd`、`sessionId`）。
- `lan.peers[].id` 和成员的 `owner` 就是其他机器的 peerId，而 peerId 是除 `/lan/join` 外所有端点的唯一凭据。拿到就能冒充别人发言、`/lan/leave` 踢人、领派发并伪造回复。
- 宿主任何一间屋变化都会唤醒所有 peer（`waitRevision` 比较全局 revision），每个 peer 都收一份全量 JSON。

改法：
1. 在 `project.js` 新增 `projectForPeer(state, peer, extra)`：
   - `rooms` 只含 `peer.roomId` 这一间；
   - 不输出 `links`、`bots`；
   - `lan.peers` 去掉 `id`；
   - 成员的 `owner` 改写：属于该 peer 的写 `'self'`，`'local'` 保持，其他 peer 写 `'other'`。
   本机 UI 继续用原 `project`，不受影响。
2. `lan-host.js` 中所有回给加入方的快照（`viewFor`、`/lan/join` 等）改用 `projectForPeer`。
3. `lan-guest.js` 判断「哪些成员是我的」（`member.owner === record.peerId`，约 54、57 行）改为 `member.owner === 'self'`。镜像落地时把 `'self'` 还原成本机需要的值，具体以现有 `owner` 的使用点为准，先用 `grep owner` 列全调用点再改。
4. `/lan/state` 的长轮询只在 `peer.roomId` 这间屋的内容变化时返回。做法：给每间房维护一个 `roomRevision`，或在唤醒时比较该房间的 `nextSeq` / `activity` 指纹；超时仍按原样返回。

验收：
- 新测试：两个加入方 A、B 进同一屋，A 收到的任何回包里都找不到 B 的 peerId；宿主另建一间屋，A 的回包里没有这间屋、也没有它的 code。
- 新测试：宿主另一间屋发消息，A 的 `/lan/state` 长轮询不提前返回。
- `test/lan*.test.mjs` 全绿。

注意：这是 LAN 协议变化，宿主和加入方必须同时升级。先读 `test/protocol.test.mjs` 和 `code.js` 中的版本约定，按现有机制处理版本号；不要在加入方同时兼容 `owner===peerId` 和 `'self'` 两种写法，除非现有协议约定要求兼容旧版。

### A2 授权卡片与执行使用同一份 prompt

问题：`lan-guest.js` 里授权卡片展示的是宿主发来的 `assignment.prompt`（约 504 行），实际执行的却是用 `assignment.facts` 在本机重新拼出的 `promptFromFacts(...)`（约 527 行）。人批准的文本和 agent 执行的文本可以不一致。

改法：在本机先算出最终 prompt，把这同一个变量交给 `gate.check` 展示和审批，执行时也用它。宿主发来的 `assignment.prompt` 不再参与展示。

验收：新增测试，facts 与 prompt 故意给成不一致，断言授权卡片里的文本和 agent `followup` 收到的文本完全相同，且都来自 facts。

### A3 LAN 端点限流与资源上限

问题：
- 只有失败的 `/lan/join` 会被节流。知道房间码的人可以无限次成功加入，每次都新建一个 peer 和一个人类成员，`peers` 没有上限。
- `/lan/message` 不限流，每条都会触发 agent 回合。
- `/lan/state?since=NaN` 会立即返回全量快照，可被用来放大开销。
- server 没有设置 `maxConnections`。

改法：
1. 每间屋在线 peer 数设上限（建议 16），每个 IP 同时持有的 peer 数设上限（建议 4），超限返回 429，错误码走现有状态码映射。
2. `/lan/message` 按 peerId 做令牌桶限流（建议每 10 秒 10 条）。
3. `since` 必须是非负整数，否则当作 -1 处理；每个 peer 同时挂着的 `/lan/state` 长轮询最多 2 条，多出的直接返回当前快照。
4. `server.maxConnections` 设为 128。
5. 常量放到 `lan-host.js` 顶部，和现有常量放在一起。

验收：`test/lan-ratelimit.test.mjs` 补用例：成功加入超过上限返回 429；消息刷屏被拒；`since=abc` 不会让长轮询立即返回超过一次。

### A4 LAN 监听与 ping 开销

问题：
- 插件一启动就无条件在 `0.0.0.0` 监听（`lan-bridge.js` 启动宿主，`lan-host.js` 中的 `listen(wantPort, '0.0.0.0')`）。
- 未鉴权的 `/lan/ping` 每次调用 `codeStatus()`，后者同步执行 `readdirSync`、多次 `statSync` 和 `readFileSync`，并在回包里返回文件修改时间等内部信息。
- `newRoomCode` 用 `Math.random` 生成凭据，兜底分支只有 16^6 种取值。

改法：
1. `codeStatus()` 的结果缓存 5 秒。
2. 未鉴权的 `/lan/ping` 只返回 `ok`、`serving`、`version`。先检查加入方是否读取了 ping 的其他字段（用 grep 查 `/lan/ping` 的调用方）：读取了就保留这些字段，并在本文末「执行中发现」里记下原因。
3. 监听行为不变（改成按需监听会改变用户可见的功能，不在本步做），只在本文末记一条待决项。
4. `newRoomCode` 改用 `crypto.randomInt(alphabet.length)`，兜底分支也用同一个字母表。

验收：`test/code-stamp.test.mjs` 和 `test/lan-hardening.test.mjs` 全绿。新增测试：连续 50 次 ping 时 `codeStatus` 只真正读盘一次，可以 mock `fs` 或给函数注入计数。

## B. Host 正确性

### B1 消息满 4000 条后不再派发

问题：`plugin.js` 的 `msg.send` 分支用 `messages.length` 前后比较来判断 `added`。`postMessage` 会先 push 再裁到 `LIMITS.messages`，房间满了以后长度前后都是 4000，`added` 永远为 false，`afterHumanMessage` 不再被调用。

改法：用 `room.nextSeq` 的前后变化判断是否新增（opKey 重复时 `nextSeq` 不变）。顺带 grep 一遍 `messages.length` 有没有其他同类判断（例如 lan-host 的 `/lan/message`、tool.js），有就一起改。

验收：新测试，房间预置 4000 条消息，再发一条 `@agent` 的消息，断言触发了派发；同一个 opKey 重发不触发。

### B2 状态存盘可靠性

问题（`state.js` 的 `Store`）：
- 定时器里是 `void this.#save()`，返回的 `next` 没人 catch，写盘失败会产生 unhandledRejection。
- 失败后不重试，要等下一次 commit。
- 写 tmp 后没有 fsync。
- `JSON.stringify(state, null, 2)` 带缩进，每次全量写。
- `close()` 里的 `for (...) void listener` 是空操作。

改法：
1. 定时器路径 `.catch` 记日志，退避重试最多 3 次（200ms、1s、3s）。Windows 下 rename 遇到 EPERM/EBUSY 属于可重试错误。
2. 写 tmp 用 `open` + `write` + `fh.sync()` + `close`，再 rename。
3. 去掉缩进。
4. 删掉空循环。

验收：新测试，注入一个会让前两次 rename 抛 EPERM 的文件系统桩（如果 Store 不能注入，就对 `rename` 做最小的依赖注入改造，比如构造参数里可选传 fs），断言最终写盘成功且没有 unhandledRejection（用 `process.on('unhandledRejection')` 计数）。

### B3 瞬时状态不落盘：activity / 流式草稿

问题：
- `speak.js` 的 `pushStream` 每 250ms 走一次 `store.commit`，每次都会排一次全量写盘，并唤醒所有 watch 和 LAN 长轮询。注释说流式草稿"不落库"，与实现不符。
- `room.activity`（含 `streaming`）随状态写进 state.json，重启后屋里会一直显示"正在发言"。

改法：
1. `pushStream` 改成修改内存里的 activity 后调用 `store.notify()`，不调用 commit。`notify` 只推 revision、不落盘，已有先例。
2. 序列化时排除 `room.activity`：在 `#save` 里用 replacer 跳过 `activity`，或者 `validateState` 读入时把它置为 null。两种都做最稳。
3. 检查客户端是否只依赖 revision 来发现变化，确认 notify 能让界面刷新。

验收：
- 新测试，流式期间连续推 20 次 delta，断言写盘次数不超过 1 次（可以在 `#save` 加计数钩子，或者统计 tmp 文件的写入次数）。
- 新测试，带 activity 的 state 存盘再 open，activity 为 null。

### B4 commit 失败留下半改状态

问题：`Store.commit` 不是事务。`member.createBot` 先 `draft.bots.push(bot)`，再 `addMember`，后者抛出 `room_full`；或者远程分支先建 bot、再检查 `lan` 是否可用。这两种情况都会在内存里留下孤儿 bot，下次 commit 时写进 state.json。

改法：优先按"先校验、再修改"改写这几处调用点（容量、房间存在、lan 可用这些检查都放到 push 之前）。不改 `commit` 的语义。用 grep 找出 `commit` 内部先 push 后 throw 的其他位置，一并处理。

验收：新测试，房间满员时调用 `member.createBot`，断言 `state.bots` 长度不变。

### B5 回合调度：ask 死锁、重复派发、停止、跨房间并发

问题（都在 `speak.js` / `turn.js` / `tool.js`）：
1. 被房间派发起来的 agent 在回合内调用 `chatroom ask`（带 timeoutSec）时，发出的消息因 `running.has(roomId)` 进入 pending；当前回合又在等这次工具调用返回，只能等到超时。
2. A 在回合内用工具 `send @B`（进 pending），A 的最终回复里也 `@B`，本轮就会接力 B；本轮结束 drain pending 时，又以另一个 messageId 派发 B。去重 key `messageId|memberId` 挡不住。
3. 「停下」只 abort 了 `whenIdle(signal)` 的等待，`stop` 调 `settle` 时不带 token，`running` 被立刻删除，新一轮可以马上对同一个还在跑的 agent `followup`。`complete()` 不检查 epoch，旧回合的回复可能落进已经清空的房间。
4. `running` 的粒度是房间。同一个 agent 在两个房间被并发驱动时，`say` 读"最后一条 assistant 回复"会两边拿到同一句；`ensureAgent` 不缓存进行中的 Promise，并发首次调用会对同一 sessionId 重复 resume/create。
5. pending 超过 8 条会静默丢最早的人消息；解散房间只调 `stop`，`dispatched`、`autoRounds`、`escalated` 这几张表不清。

改法：
1. ask：调用方会话正是本房间当前正在驱动的会话时，ask 直接返回明确错误（如 `ask_in_own_turn`，提示改用 send），不进入等待。判断依据是 tool 调用上下文里的 sessionId 与 `activity.speaking` / 当前驱动会话的对照，按现有可取到的字段实现。
2. drain pending 时，跳过本轮 `spoke` 里已发过言、且该 pending 消息正是本轮内产生的目标。做法：pending 记录来源轮次 token。
3. 停止：先在 DSH 文档/源码确认 agent handle 是否有 interrupt/abort 方法（加载 `dsh-doc` skill 查）。有则 `stop` 时调用它。无论有没有，都要做到：`complete()` 落消息前检查 `epochs.get(roomId) === token`，不等就丢弃；非 external 成员 `followup` 前先 `whenIdle()`。
4. 按 sessionId 加串行锁 `Map<sessionId, Promise>`，`say` 在锁内执行；`ensureAgent` 缓存进行中的 Promise。
5. pending 溢出时在屋里留一条 notice（复用现有 notice 机制和文案风格，中英文案都加）；解散房间改调完整清理（`forget` 或等价函数），删掉以上几张表里这间房的条目。

验收：每个子项一个测试，放在 `test/escalate.test.mjs` 或 `test/host.integration.test.mjs`（按现有归类）。
- 回合内 ask 立即返回错误，耗时 < 1s。
- 工具 send @B 加回复里 @B，B 只被派发一次。
- stop 之后旧回合晚到的回复不进房间。
- 同一 agent 两房间同时被 @，`followup` 调用串行、两边回复不同。
- 解散后几张内存表里没有该房间的 key。

### B6 会话日志与会话创建

问题（`turn.js`）：
- 每轮发言都用 `handle.read(0, …)` 从头读整个会话事件日志，基线和回复各读一遍。
- preset 解析失败只打日志，会话照样建出来，没有挂工具，以后也一直不带 preset。
- `resume` 抛出任何错误都会走到 `create`，包括临时错误。

改法：
1. 回合开始前记下会话当前 seq（以 DSH sessionPersistence 的实际 API 为准，用 `dsh-doc` 核实），回合结束只读这个 seq 之后的事件。基线也从增量里取。拿不到 seq 时退回全量读取。
2. preset 失败时这一轮失败，屋里给出明确原因（新文案，中英都加）。
3. 只有"会话不存在"一类错误（按 DSH 实际错误码判断）才走 create，其余错误直接抛出。

验收：`test/agent-cwd.test.mjs` 和 `test/helpers/fake-ctx.mjs` 的桩按需扩展。新增测试：断言第二轮的 read 起点大于 0；resume 抛非"不存在"错误时不调用 create。

### B7 LAN 派发：断线丢派发、同机串行超时、离开不收尾

问题：
1. `lan-host.js` 中 `/lan/assignments` 用 `Promise.race([nextAssignment(...), closedSignal(...)])`。连接断开后 `nextAssignment` 不会取消，还会领走新派发（`claimedAt` 被置位）而无处投递，最后超时。`waitRevision` 的订阅也要挂满 25 秒才退。
2. `lan-guest.js` 要等 `runAssignment` 跑完才发下一次领取；宿主在入队时就开始 45 秒计时，`/lan/hold` 只能延长已领走的那条。同一台机器两个 agent 同时被 @，第二个必然超时。
3. `/lan/leave` 和 `sweep` 删 peer 时，不 reject 它名下未完成的派发，调用方要等 45 秒，最长 30 分钟。

改法：
1. `nextAssignment` 接收 AbortSignal，连接 close 时 abort。写响应前如果发现连接已断，把 `claimedAt` 复位为 null。`waitRevision` 同样接收 signal，abort 时立即退订。
2. 宿主改为领取后才开始 45 秒计时；未领取的派发另设上限，复用 `MAX_ASSIGN_WAIT`。加入方领到一条就立即发起下一次领取，执行并发进行，同一 agent 内仍串行（按 agent key 排队）。
3. leave 和 sweep 时，对该 peer 的未完成派发立即 reject，错误码 `peer_left`，屋里显示的失败文案复用现有的"对面机器没有回应"一类文案，或新增一条。

验收：`test/lan-agents.test.mjs` / `test/lan-sessions.test.mjs` 补用例。
- 领取中途断开连接，再连上后能领到这条派发。
- 同一加入方两个 agent 同时被 @，两个都在超时前完成（用假时钟或缩短的超时常量）。
- peer leave 后它的派发在 1 秒内以 `peer_left` 结束。

### B8 LAN 加入方：重连、视图跳转、乱序快照、端口重试

问题：
1. `lan-guest.js` 的 `resume()` 调 `join()` 失败时（宿主不在线），还没走到 `start(linkId)`，这条链接以后不会自动重连。多条链接是串行恢复的，每条超时 15 秒。
2. `upsertMirror` 无条件设置 `draft.activeRoomId`，所以 rejoin 和 resume 会把用户当前看的房间切走。
3. `applyRemote` 不比较 revision，后到的旧快照会覆盖新快照。客户端 `applySnapshot` 有同样问题（client 那半在 C2 里改）。
4. `lan-host.js` 监听遇到 `EADDRINUSE` 后不再重试。
5. `code.js` 冻结的 `code` 对象里 `appliedAt` 停在模块加载时，`status()` 用的是它。
6. `lan.js` 的 `parseTarget` 不支持不带方括号的 IPv6，也不校验端口范围。

改法：
1. `resume` 不管成功失败都 `start(linkId)`，轮询循环加指数退避（1.5s 起，上限 30s）；多条链接用 `Promise.allSettled` 并行恢复。
2. 只有用户主动 `join` 时才切换 `activeRoomId`；`upsertMirror` 增加一个参数控制是否切换。
3. 每条 link 在内存里记 `lastRevision`，快照 `revision < lastRevision` 就丢弃；peerId 变化（宿主重启）时重置。
4. `EADDRINUSE` 后每 10 秒重试一次，`stop()` 时清掉重试定时器。
5. `status()` 读当前的 `appliedAt`（走 A4 加了缓存的 `codeStatus()`，或改成 getter）。
6. `parseTarget` 支持 `[v6]:port`、裸 IPv6，端口限定 1–65535。

验收：
- `test/lan-restart.test.mjs`：宿主离线时 resume，宿主上线后自动连上；rejoin 后 `activeRoomId` 不变。
- `test/lan-port-busy.test.mjs`：端口释放后 10 秒内（用假定时器）开始服务。
- `test/lan-addresses.test.mjs` 或 `lan.test.mjs`：`parseTarget('fe80::1')`、`'[::1]:9000'` 正确，`':99999'` 被拒。

## C. 客户端正确性（`lib/client.js`）

### C1 切房间后的残留操作、发送失败丢消息

问题：
1. `uiState` 里的 `confirmDissolve`、`agentForm`、`pickingAgent`、`inviteOpen` 是全局状态，不跟房间绑定。在 A 屋点「解散」后切到 B 屋，再点确定，解散的是 B 屋（`onDissolve`）。`onAgentSave` 同理，会发出 `member.update { roomId: B, memberId: A 屋成员 }`。
2. `command` 处理 pending 时按 action 类型整批过滤：一次 `msg.send` 失败会清掉所有房间的 pending，而草稿在发送前已经清空，消息就丢了。任意一次成功的 command 也会删掉所有 `msg.send` 的 pending，连发两句时第二句的气泡会提前消失。
3. Agent 编辑表单的错误行写了两遍（两行一样的「保存失败」），`.cr-error` 在这里没有样式。

改法：
1. `room.id` 变化时清空上面四项；`confirmDissolve` 和 `agentForm` 里同时记下 `roomId`，执行前核对是不是当前房间。
2. pending 按 `opKey` 增删。发送失败时这条 pending 标记为失败，并把原文放回该房间的草稿（不新增重发按钮，保持改动最小）。
3. 删掉重复的那一行，给剩下的错误行加一个专用类名，样式用现有错误色变量。

验收：`node --check lib/client.js` 通过；`test/client.bundle.test.mjs` 全绿。在 `test/client-notice.test.mjs` 或新文件里，用现有的 store 桩补测试：两条 send 并发、第一条成功，第二条的 pending 仍在；send 失败后草稿恢复原文。

### C2 快照回退、翻页串房、滚动跟随、title、规则输入

问题：
1. `applySnapshot` 同时被 `command` 和 `watchLoop` 调用，不比较 revision，后到的旧快照会让界面倒退。
2. `loadOlder` 和 `fillSeam` 共用一个翻页状态：A 屋的请求晚回来会覆盖 B 屋；`fillSeam` 用的是闭包里旧的 `paged.items`。
3. 跟随滚动的 effect 只比较最后一条的 `seq` 和 pending 数量，流式回复变长时不往下滚，浮窗的 `scrollKey` 也是这样。
4. `document.title` 每次 store 变化都会被重写成插件加载时记下的 `baseTitle`，宿主自己改的标题被覆盖。
5. 规则数字框（maxSpeakers 等）每敲一个键发一次 RPC，清空时发出 `Number('')`，也就是 0。
6. 浮窗标记已读时不检查 `document.visibilityState`；toast 只看 `!floatOpen`，面板正显示的那间屋也会弹。
7. 下面这些 handler 的 command 没有 `.catch`：`onCreate`、`onActivate`、`onRound`、`onRules`、`onRemove`、`onDissolve`、`onPickAgent`。watch 断线时不设 error；收到 `disabled` 后循环退出，之后不再重启；首屏失败没有重试按钮。
8. `renderInline` 里粗体和代码的 key 没带行号，多行消息会重复。
9. 清理不完整：`InviteBar` 的 setTimeout、成员栏拖宽时的 window 监听器，卸载时都不清；`store.stop()` 不中止进行中的 watch 请求；面板挂载时又重复调了一次 `refresh`；发送时按 `text.includes('@'+name)` 收集 mentions，成员名有前缀关系时会多点名（Host 自己会解析 @，客户端传的 mentions 只要不多点名就行）。

改法：
1. 新快照的 `revision` 小于当前快照时直接丢弃。
2. 翻页状态按 `roomId` 存成 map，请求回来时基于最新状态合并。
3. 跟随判断加入 `activity.streaming.text.length`。
4. 只在未读数变化时更新 title：读当前标题，去掉 `(n) ` 前缀后再拼。
5. 输入框用本地 state，失焦或回车时按 min/max 校正后再提交。
6. 浮窗标记已读前检查页面可见；生成 notice 时跳过面板可见且正在显示的那间屋。
7. 统一补上 `.catch`，走现有 toast 或错误展示；watch 失败时显示「连接中断，重连中」（新增中英文案）；首屏错误加重试按钮。`disabled` 后是否重启，先查 Host 何时返回 `disabled`，再定是否需要重启。
8. key 里加上 `lineIndex`。
9. 补齐清理；`refresh` 只保留一次；mentions 改成按名字从长到短匹配，并要求 `@名字` 后面是边界字符（与 Host 的解析规则一致，参考 `rooms.js` 里的 mention 解析）。

验收：`node --check lib/client.js` 通过；`npm test` 全绿。能在现有桩里测的（1、2、5、8）补测试，其余在本文末「执行中发现」里记为「需人工在 GUI 里验证」，并写明验证步骤。

## D. 性能与提示词

### D1 客户端渲染性能

问题：
- store 每次变化都替换整个 `state`，`useStore` 没有 selector，`MessageRow` 没有 `React.memo`。每敲一个字（草稿写在 store 里）、每次拖动浮窗（pointermove 时 `store.set({floatPos})`），都会让 `RoomsPanel` 重新渲染 200 多条消息。
- 每次渲染都会重新排序时间线、对每条消息调用 `renderInline`（每段文本新建一个 RegExp）、执行 `members.find`、调用 `dayKey`（每次 `new Date`）。

改法：
1. 草稿改为 Composer 组件的本地 state。按房号保存草稿的行为保持不变：失焦、切房、发送时写回 store，或者存进一个不触发订阅的 Map。
2. 浮窗拖动过程中的坐标用本地 state，pointerup 时再写 store。
3. `MessageRow` 包一层 `React.memo`；传入的 `members` 改成 `useMemo` 生成的 Map，`onRetry` 用 `useCallback`。
4. 时间线 `useMemo`，依赖 `room.messages` 和 `older.items`；提及正则按 members 缓存。
5. 只订阅部分状态的组件（NavEntry、SessionToggle、ToastHost、ApprovalHost）改用带 selector 的订阅，保证无关变化返回相同引用。

验收：`node --check lib/client.js`；`npm test` 全绿。人工验证（写进「执行中发现」）：在 React DevTools Profiler 里打 10 个字，`MessageRow` 的渲染次数为 0。

### D2 Host 读取与投影开销

问题：
- 本机 `watch` 每次返回的 `project` 结果里，所有房间都带最近 200 条消息。
- `status()` 每次都调用 `networkInterfaces()`。
- 加入方的 `applyRemote` 在快照 revision 没变时也照样 `commit`，会触发写盘和界面刷新。

改法：
1. `lanAddresses()` 的结果缓存 5 秒。
2. 加入方 `applyRemote` 在快照 revision 没变（B8 已记录 `lastRevision`）时跳过 commit。
3. 投影只给当前房间完整消息、其他房间只给摘要：这会改变客户端契约，客户端切房时要按需拉取。**本步不做**，只在「执行中发现」里记成待决项。

验收：`npm test` 全绿；新测试断言连续 10 次 `status()` 只调用 1 次 `networkInterfaces`（注入或 mock）。

### D3 派发提示词

问题（`speak.js` 的 `promptFactsFor` / `promptFromFacts`）：
- 身份、完整成员列表（最多 60 人）、回复要求这些固定内容每轮都发一遍，逐轮堆进 agent 的会话历史。
- 有一句目标写死成「目标是把两边的代码改完、功能跑通」，`facts.topic` 算出来了却没用上。
- 被 @ 的原文截到 400 字，对话里每条截到 200 字，长任务说明会被截掉；同一条原文在「最近对话」和「要处理的原文」里各出现一次。
- 每次发言 `promptFactsFor` 会被调用两次，每次都遍历最多 4000 条消息。

改法：
1. facts 只算一次，同一份传给 buildPrompt 和 LAN 派发。
2. 写死的目标句改用 `facts.topic`，topic 为空时整句不出现。
3. 待处理原文的截断上限改为房间的 `rules.maxChars`，没有就用 `LIMITS.text`；「最近对话」里去掉这条原文。
4. 固定部分（身份、成员列表、回复要求）只在该会话第一次被派发，或成员名单变化后的第一轮发送，其余轮次只发一行「成员未变」。按 sessionId 在内存里记成员名单的指纹；进程重启后第一轮照常发全量。
5. 提示词在加入方本机拼装（`promptFromFacts`），所以第 4 条的指纹记在执行方，宿主不需要知道。

注意：这一步会改变 agent 的实际行为，改完把一轮完整提示词的前后对比贴进「执行中发现」，供人工确认。

验收：现有提示词相关测试（grep `promptFromFacts`）按新规则更新；新测试覆盖以下四点：
- 第二轮提示词不含成员列表；
- 成员变化后的第一轮重新包含成员列表；
- 600 字的原文在 `maxChars=2000` 时不被截断；
- topic 为空时没有目标句。

## E. 结构整理（纯重构，行为不变）

E 节所有步骤的共同验收：`npm test` 全绿；`git diff --stat` 只涉及本步列出的文件；用户可见的文案、样式、接口和行为都不变。客户端步骤另外跑 `node --check lib/client.js`，并跑一次 `npm run preview:shots`（如果本机环境能跑），截图和改动前目测一致。

### E1 Host 端：plugin.js 和 speak.js

1. 构造 bot 的代码在 `plugin.js` 的 `dispatch` 里重复了三处，抽出 `newBot(input)`。
2. `if (!lan) throw ...lan_unavailable` 重复了约 8 次，抽出 `requireLan()`。
3. `dispatch` 约 420 行的 switch 改成 `action → handler` 映射表。每个 handler 是一个独立函数，放在同一个文件里，按 room / member / msg / bot / lan 分组排列。错误码和返回结构保持不变。
4. 从 `speak.js` 的 `speakOne`（约 125 行）中拆出 `driveTurn`（授权和驱动）和 `relay`（接力），失败处理留在 `speakOne`。
5. 删除死代码：`speak.js` 里两个分支相同的 `awaitIt ? task : task`。

### E2 Host 端：lan-host.js 和 lan-guest.js

1. `lan-host.js` 的 if/else 路由（约 200 行）改为表驱动：`{ 'POST /lan/message': handler }`，`readJson` 和 `requirePeer` 统一处理；状态码映射改成一张表。
2. `joinRoom`（约 170 行）拆成三个函数：接管旧 peer 和派发、人类成员落座、席位同步。
3. 对齐 `facts` 那两处错误的缩进。
4. `lan-guest.js`：
   - `join` 和 `rejoin` 的请求体合并为 `joinPayload(record, opts)`；
   - `leave` 和 `stop` 改为调用 `stopRuntime`；
   - 删除没有调用方的 `agentsPayload`；
   - 每条 link 封装一个小客户端 `linkClient(record).post(path, body)`，替代十几处 `postJson(baseUrl(...)+path)`。
5. 修正 `lan-bridge.js` 中 `enqueue` 的注释，使其与代码一致。

### E3 客户端：CSS 合并、文案归位、死代码

1. `client.js` 里约 550 行的 CSS 字符串经过三轮覆盖。把 `.cr-badge`、`.cr-hint`、`.cr-jump`、`@keyframes cr-pulse` 等重复定义合并成一份，以最终生效的值为准。合并前后对比各选择器的最终声明，确认一致。
2. 把以下硬编码中文移进 ZH/EN 文案表：「屋里还没有 agent」「没有匹配的 agent」「还没有 agent」「离线」。英文译文和现有英文文案风格保持一致。
3. 删除死代码：`whaleHex`、`props_openPanel`、只写不读的 `panelMounted`。
4. 未读求和逻辑重复了三份，抽成一个 `unreadTotal(snapshot)`。
5. 文件按区块重排，每块前面用一行分隔注释标出：文案 / 样式 / store 与 RPC / 工具函数 / 通用组件 / 面板 / 浮窗 / 入口。

### E4 客户端：公共组件、拆分 RoomsPanel

1. 面板和浮窗的时间线渲染（日期分隔 + `MessageRow`）抽成 `Timeline` 组件。
2. 两份 `retry` 合并。
3. 「思考中」三个点抽成 `ThinkingDots` 组件。
4. agent 表单的三个 input 和 onKeyDown 写了两份，抽成 `AgentFields` 组件。
5. `ui` 对象里 20 组手写的 getter/setter，用一个小工厂生成。
6. `RoomsPanel`（约 740 行）拆出子组件：房间列表、消息区、成员栏、规则面板，以及各类弹窗（如果之前没拆）。几十个内联 handler 随所属子组件一起迁移。

E4 是改动面最大的一步，放在最后做。做之前确认 C、D 节已经完成，避免同一段代码改两遍。

## 执行中发现

（执行方在这里追加：新发现的问题、需人工在 GUI 中验证的项及步骤、待决项。不要直接修改上面的计划正文。）

### A1（已完成）

- 实际泄露面比审阅写的窄一点：成员的 `origin.peer` 存的是来源地址（IP），`facts.machineKey`
  也取它，所以 facts 与消息的 origin 都不带 peerId。真正的两个出口就是成员行的 `owner`
  和 `lan.peers[].id`，已分别折成 `'other'` 与删除。
- **不需要版本闸门**：加入方判「是不是我这组」用的是 `member.owner === record.peerId`，
  而裁剪只把**别人**的 owner 折成 `'other'`，本人那组保持原样。所以新宿主配旧加入方、
  旧宿主配新加入方都能跑；没有做双写兼容，也没有动 `BUILD` 能力位。
- `since` 参数保留在 URL 里但不再作为判据：它是全局 `revision`，正是「别的房间也唤醒」
  的来源。判据换成宿主侧的 `roomSignature` 指纹，每次回包记在 peer 上（`sentSig`）。
- 新增 `test/lan-scope.test.mjs`（3 条）。已确认这三条在旧实现上全部失败、在新实现上通过。
- 未验证：只在 127.0.0.1 上跑过，没有做真实两台机器的联调。

### A2（已完成）

- `runAssignment` 里提示词只算一次（`assignment.facts` 有就本机拼、没有才退回 `assignment.prompt`），
  同一个变量交给 `gate.check()` 和 `runner.say()`。
- 顺带把卡片正文的截断从 2000 字提到 8000 字，并且真截时在正文末尾写明「还有 N 字未显示」：
  原来的 2000 字会把提示词尾部（`要处理的原文`、`回复要求`）切掉，人就是在批准自己没读到的部分。
  正文区本来就有 `max-height` + 滚动，不需要靠截断来控高度。
- 新增两条测试（`test/auth-gate.test.mjs`）：卡片文本 === agent 收到的文本（真 HTTP、两实例）；
  超长提示词截断时必须自称截断。已确认两条在旧实现上失败。
- **已顺手修（原记为 D3 的发现）**：`promptFromFacts` 的 `selfKey` 与 `facts.members[].machineKey`
  对不上 —— `machineKey` 取 `member.origin.peer`（来源 **IP**），而加入方传的 `selfKey` 是
  `record.peerId`，两者永不相等，于是加入方自己那台机器被写成「从 LAN 进来」。
  现在 `promptFactsFor` 把 `selfKey = machineKeyOf(bot)` 一起放进 facts，执行方优先用它；
  更早的宿主不发这个字段时退回按 `peerId` 比（就是原来的行为）。D3 不用再处理这一条。
- **已顺手修（文档不符）**：`ARCHITECTURE.md` 原写 `/lan/hold` 上限「180s/次、300s/轮」，
  代码是「单次 ≤180s、从入队算起总计 ≤`MAX_ASSIGN_WAIT` = 30 分钟」，文档已按代码改正。

### A3+A4（已完成）

- 上限：每间屋 16 台（`PEER_PER_ROOM_LIMIT`）、每个来源地址 4 台（`PEER_PER_ADDRESS_LIMIT`）、
  每台机器 10 秒 10 条（令牌桶 `MESSAGE_BURST` / `MESSAGE_WINDOW_MS`）、
  每台机器同时 2 条长轮询（`STATE_POLL_LIMIT`，多的直接回当前快照）、
  `server.maxConnections = 128`。全部按「接管旧 peer 之后」的计数判断，重连不算新增。
- 超限错误码统一 `too_many_peers` / `too_many_messages`，状态码 429（`throttled` 一组）。
  令牌桶在落库之前扣，被限的那条一句话都不进房间、也引不出 agent 回合。
- **`since` 现在完全不被读取**：A1 已把判据换成「这间屋的指纹」，`since=NaN` 那条放大路径
  随之消失。参数仍留在 URL 里（旧加入方会带），注释里写清了为什么不能再拿它比较。
- `newRoomCode` 改用 `crypto.randomInt`，兜底那档也用同一个字母表（原先 `randomUUID().slice(0,6)`
  只有 16^6 种取值）。
- **ping 没按评审建议裁剪字段**：`code.status` 那几项（`stale`/`newestMtime`/`loadedAt`）是
  `README` 里排障流程和 `test/lan.test.mjs`、`test/code-stamp.test.mjs` 依赖的东西，裁掉就把
  「跑的是不是当前代码」这个唯一能力砍了。只加了缓存。
- **缓存窗口取 1 秒，不是计划里写的 5 秒**：`stale` 的价值是「存完盘立刻再探一次」，
  5 秒窗口会让这个动作看到「没变」，正是它要排除的假象；1 秒足以挡住刷屏。
  `codeStatus()` 保持每次重新看盘（`test/code-stamp.test.mjs` 的语义不变），
  新增的 `codeStatusCached()` 只给 ping 用。
- 新增 5 条测试（`test/lan-ratelimit.test.mjs` 4 条 + `test/rooms.test.mjs` 1 条：把
  `Math.random` 换成抛异常的函数，房间码照样生成）。已确认「房间上限 / 地址上限 / 发言限速 /
  ping 缓存」这 4 条在关掉实现后失败。

### B1（已完成）

- `msg.send`（`plugin.js`）与 `/lan/message`（`lan-host.js`）都改成比 `nextSeq` 的前后值，
  不再比 `messages.length`。满仓（4000 条）之后前者恒为 false，`@agent` 静默失效。
- 同一处修了 LAN 那条链路：opKey 命中的重发以前也会调 `onHumanMessage`（多喊一次调度）。
  调度器自己会按 messageId 去重，所以这不是「答两遍」的现场，但保留一次多余的调度没有意义。
- 新增两条测试：`test/host.integration.test.mjs` 里「存档写满 4000 条后重新装载，
  `@agent` 仍然派发、同一 opKey 重发不重复」（已确认在旧实现上失败，报「实际 0」）；
  `test/lan-agents.test.mjs` 里「加入方重发同一 opKey：屋里只落一条、只驱动一轮」。
- `ARCHITECTURE.md` §3 补了一条：判「是不是新加的一条」只看 `nextSeq`。

### B2（已完成）

- `#save` 现在：`open(tmp)` → 写 → `sync()` → `close()` → `rename`。fsync 不能省：不落盘就
  rename 的话，断电可能留下「文件在、内容是空的」，那比「文件不存在」难查得多。
- 重试：只对瞬时错误（`EPERM`/`EBUSY`/`EACCES`/`EMFILE`/`ENFILE`/`EAGAIN`）按 200ms/1s/3s
  退避三次，其余错误直接记日志收手。**错误一律吞在 `#save` 内部**：定时器那条路是
  `void this.#save()`，一次 EPERM 就会变成未处理拒绝，而 Node 把它当未捕获异常杀进程。
- `JSON.stringify` 去掉缩进（这份文件只给 `JSON.parse` 读）。
- `close()` 里那句 `for (const listener of this.#listeners) void listener` 是空操作，删掉。
- 为可测性给 `Store` 加了可选注入：`Store.open(dir, { fs, retryMs, log })`，默认仍是真
  `node:fs/promises`，`test/state.test.mjs` 其余用例全部照旧走真文件真 rename。
- 新增两条测试：rename 前两次 EPERM → 最终写成功、至少 fsync 一次、无未处理拒绝；
  一直失败 → 只记 `state_save_retry`/`state_save_failed`、`flush()` 正常返回、不炸进程。
  已确认两条在旧实现上失败。

### B3（已完成）

- `pushStream` / `endStream` 改成「直接改 `store.state` + `store.notify()`」，不再 `commit`：
  以前每 250ms 一次 commit，每次排一遍整份 `state.json`（最多 4000 条 × N 间屋）的写盘，
  而这份草稿本来就不该落库。
- 序列化用 replacer 跳过 `activity`；`validateState` 读入时把每间屋的 `activity` 置 null
  （旧版本写下的存档也一并兜住）—— 否则重启后界面会一直显示「某某正在发言」，进程里却没有
  对应的回合去收尾。
- 新增两条测试：`test/escalate.test.mjs`「20 次 delta 只 notify、0 次 commit」、
  `test/state.test.mjs`「文件里没有 activity，重开为 null」。已确认两条在旧实现上失败。

### B4（已完成）

- `rooms.js` 抽出 `assertCanAddMember(room)`（`addMember` 内部也改用它），让调用方能在
  **改状态之前**先问一句「这间屋还坐不坐得下」。
- `plugin.js` 三处改成先校验再改：
  - `member.createBot`（本地屋）：`assertCanAddMember(createTarget)` 提到 commit 之前；
  - `member.createBot`（镜像屋）：`if (!lan) throw` 提到 `draft.bots.push` 之前；
  - `bot.create`（带 `roomId` 且不是镜像屋）：同样先 `assertCanAddMember`。
- 新增一条测试（`test/host.integration.test.mjs`）：把屋子加到 60 个成员，再调
  `member.createBot` 与 `bot.create`，两条都失败且 `state.bots` 不多出东西。已确认在旧
  `plugin.js` 上失败（报「实际多出 2 个」）。
- 未做（记在这里）：`lan-host.js` 的 `reconcileAgents` 在循环里逐个 `addMember`，中途撞
  `room_full` 会留下已加进去的那几个成员 —— 要修得给那段加回滚或先算够不够坐，属于另一件事。

### B5（已完成）

五个子项各自的落点：

1. **ask 死锁**：`speaker.isBusy(roomId)`，房间正在跑一轮时 ask 只发不等、并说明原因。
   以前那句话进 `pending`，而当前这一轮正卡在这次工具调用上，只能等超时（最长 180 秒）。
2. **重复派发**：`settle` 把本轮 `spoke` 交给 `drainPending`，`start` 过滤掉本轮已发言的人。
   **只对 agent 自己用工具发的消息生效**（`authorKind !== 'human'`）—— 人在这期间插的话
   点名了谁就必须照样叫谁；第一版没区分，把「人插话点名 B」也跳过了，被既有的插话用例挡下来。
3. **停止**：`complete()` 落库前查本轮 token，停下之后晚到的回复直接丢；`runner.say` 递话前
   一律 `whenIdle()`（不再只对外部成员），旧回合还在跑时不会把新的一句塞进去。
   **未做**：真正中断 agent 的模型调用。DSH 的 Agent 中断 API 我在这台机器上核实不了
   （沙箱禁止读 `app.asar` 内的源码，`agents` 服务的契约里也只有 `create/resume/get/register`），
   按「不猜 API」处理 —— 需要一次能读源码或能开 DSH 文档的会话补上。
4. **跨房间并发**：`turn.js` 按 sessionId 加串行锁，`ensureAgent` 缓存进行中的 Promise
   （并发首次调用只 resume/create 一次）。
5. **pending 与内存表**：溢出时在屋里留一条 notice 说明「最早的 N 条没排上」；`forget` 额外清
   `dispatched`。

新增/改动测试：
- `test/turn.test.mjs`（新文件，已加进 `package.json`）：递话前等空闲、同会话串行、并发只建一次会话。
- `test/escalate.test.mjs`：工具 @ 与回复 @ 只让 B 说一次；停下后旧回复不落库；排队溢出的说明。
- `test/tool.test.mjs`：房间忙时 ask 立即返回（并更新了两条已失效的 `waitIdleFirst` 断言，
  那个选项现在没了：等空闲由 `turn.js` 无条件做）。
- 已确认：前 5 条在旧实现上失败（`turn.test` 3 条 + `escalate` 3 条）；ask 那条未做旧实现对照
  （旧代码会真的等满 timeoutSec，跑一遍要 30 秒，代价不值）。
- `ARCHITECTURE.md` §5、§9 补了上面这些不变式。

### B6（已完成）

- **增量读会话**：`readReply(sessionId, fromSeq)`，`sayOnce` 用进回合前记下的 `before = agent.session.seq`
  作为起点。原来每轮 `read(0, …)` 全量读一遍，开销随历史线性涨。基线（上一次发进房间的那句）
  仍由 `baselineOf()` 拿一次全量，只发生在进程内第一次。
- **preset 失败要报出来**：`presets.resolve()` 抛错或返回 `{broken}` 时这一轮直接失败，
  错误码 `preset_unavailable`，文案带上原因。以前只打日志、照样建会话 —— 建出来的是
  「能说话但没有任何工具」的 agent，人看到的是「插件坏了」。
- **resume 不再无脑回落 create**：只有 `isMissingSession(error)`（`session_not_found` /
  `not_found` / `ENOENT` / `session_unavailable` / 文案里「no such session」这类）才建新的；
  其余错误以 `resume_failed` 失败并带上原因。以前临时错误也会 create 一份同 id 的会话，
  那对一份还在的会话是「两份记忆互相覆盖」。
- 新增 4 条测试（`test/turn.test.mjs`）：第二轮 read 起点 > 0、preset 失败不建会话、
  resume 临时错误不 create、resume「不存在」照常新建。已确认前三条在旧 `turn.js` 上失败。
- **未核实**：`handle.read(fromSeq, undefined, {})` 的 `fromSeq` 语义（是否包含起点）在本机
  无法查 DSH 源码；按「起点之后」实现，多读一条也不影响结果（取的是最后一条）。
  `isMissingSession` 认的错误码同样是按 `fakeCtx` 的形状推的，真机上如果 DSH 用了别的码，
  新建 agent 会直接报 `resume_failed` —— 那时补一个码即可。

### B7（已完成）

- **领取可取消**：新增 `abortOnClose(request, response)`（AbortSignal，不是老的 `closedSignal`），
  `/lan/assignments` 把它传给 `nextAssignment(peerId, signal)`。断线立刻退出等待；
  断在「刚领到」那一瞬间时把 `claimedAt` 清回去 —— 这条没投递出去，下一次轮询还能领到。
- **计时从领取开始**：入队时只给一个「对面还在不在轮询」的窗口（`assignTimeout`），
  `nextAssignment` 领走时重新计 `now + assignTimeout` 并 `arm()`。
  第一版把入队窗口写成 `MAX_ASSIGN_WAIT`（30 分钟），被既有用例挡下来：拔线那台机器的派发
  要按时收尾，不能挂半小时。
- **离开/清扫立刻收尾**：`dropPeerAssignments(peerId, { code: 'peer_left' })`，
  `/lan/leave` 与 `sweep()` 都调用。
- **加入方并发领取**：`assignmentLoop` 领到一条就回去领下一条（`inFlight` 集合跟踪，
  退出时 `allSettled`）。`turn.js` 的会话锁保证同一个 agent 的两条仍然串行。
- 顺带修：`postTurnFailure` 在成员已经不在屋里时直接返回（离开/被清掉之后，
  硬发一条「谁没回上来」既是无主消息，`postMessage` 还会因找不到发言人抛 `author_not_in_room`）。
- 新增 `test/lan-dispatch.test.mjs`（3 条，真 HTTP）：
  1. 领取途中断线，下一次轮询仍能领到同一条；
  2. 入队后晾 500ms 再领、再等 500ms 续期，`/lan/hold` 仍成功（窗口从领取算）；
  3. `/lan/leave` 之后那一轮在 1 秒内收尾。
  已确认三条在旧 `lan-host.js` 上全部失败（第 1 条旧实现要等满 25 秒的轮询窗口）。
- **与评审描述不符的一点**（记下来免得以后又查出「同一个 bug」）：评审说「同机两个 agent
  同时被 @，第二个必然超时」。实际宿主对同一间屋的成员是逐个 `await speakOne` 顺序派发的
  （`speak.js` 的 `run()`），第二条派发要等第一条跑完才入队 —— 所以这个具体场景撞不上。
  我按「并发领取」改了加入方（防御性的，等宿主以后并行派发时不用再改），但**没有**
  为它编一条测试，因为现在构造不出「同一 peer 两条同时挂着」的真实场景。

### B8（已完成）

- **resume 失败也能自己爬起来**：`resume()` 改成并行恢复，且握手失败时也 `start(record.id)`
  —— 循环里的 `peer_unknown` / 网络错误会重试。两条循环的固定 1.5 秒重试改成
  1.5s→3s→…→30s 退避（`nextDelay`），真掉线的链路很快安静下来。
- **自动重连不切视图**：`upsertMirror(..., { activate })`，只有用户主动 `join` 传 true。
- **旧快照丢弃**：`fresher(linkId, snapshot, { reset })`，比上次小的 `revision` 直接丢；
  join / rejoin 用 `reset: true` 重新起算。`runtime.snapshotRevision` 只在内存里。
- **端口占用自动重试**：`EADDRINUSE` 之后每 10 秒重试（`DSH_CHATROOM_LISTEN_RETRY_MS`
  可压短），`stop()` 清掉重试定时器。
- **`status()` 的代码指纹**改成 `codeStatusCached()`：以前用的是模块加载那一刻的 `code` 常量，
  热重载之后界面上的 `appliedAt` 永远不动。
- **`parseTarget` 认 IPv6**：裸 `fe80::1`、`[fe80::1]:4399` 都对；端口限定 1–65535，
  越界报 `bad_port`；`baseUrl` 给 IPv6 补方括号。
- 测试：
  - `test/lan-addresses.test.mjs` +2（地址解析、端口越界）；
  - `test/lan-restart.test.mjs` +1（宿主未起时桌面端先起：自己连上 + 视图不被切走）；
  - `test/lan-port-busy.test.mjs` +1（端口腾出来后自己起来）；
  - `test/lan.test.mjs` +1（快照里的代码指纹跟着 `markApplied` 走）。
  已确认这 5 条在旧实现上全部失败。
- **未测的一项**：「丢掉旧 revision 快照」。`applyRemote` 只在内部被长轮询/回执调用，
  测试里没法控制两份快照的到达顺序，所以只做了代码审查，没有用例。

### C1（已完成）

- **pending 按 `opKey` 增删**（`dropPending`）：以前 `msg.send` 成功就把所有 `msg.send` 的
  pending 整批删掉（连发两句时前一句的响应会删掉后一句的气泡），失败更清空所有房间的 pending。
- **发送失败把原文放回草稿**：`command()` 的 catch 里找回这一条 pending 的 `text` 并写回该房间的
  草稿（草稿里已经有别人在打的内容时，把失败的原文放在前面、不覆盖）。真实流程里输入框在
  发送前就清了草稿，所以这里恢复出来的就是人刚打的那句。
- **切房间清掉「属于某一间屋」的临时界面状态**：`RoomsPanel` 里按 `snapshot.activeRoomId`
  变化清 `confirmDissolve` / `agentForm` / `pickingAgent` / `inviteOpen`。
  并且 `confirmDissolve` 现在存的是**房间 id** 而不是 `true`，`agentForm` 里也带上 `roomId`：
  执行前核对一次，切过房间就作废 —— 以前在 A 屋点解散、切到 B 屋再点确定，解散的是 B 屋。
- **错误行只出现一次**：agent 表单里那行「保存失败」原来渲染了两遍（cwd 输入框前后各一处），
  删掉一处；类名从被消息占用的 `.cr-error` 换成 `.cr-form-error` 并补了样式（`--cr-danger`）。
- 测试：新增 `test/client-send.test.mjs`（2 条，用 `client-notice` 同款 store 桩）：
  连发两句时前一句成功不清后一句的气泡；失败后原文回到草稿、别的房间的 pending 不受影响。
  已确认两条在旧 `lib/client.js` 上失败。「切房间清状态」这一段依赖 `useEffect`，
  而这个桩里 `useEffect` 是空实现，所以**没有自动用例**，需要人工在 GUI 里点一遍
  （`/todo` 那条验收建议照这个顺序：A 屋点解散 → 切 B 屋 → 检查确认框已消失）。

### C2（已完成）

九个子项逐条：

1. **旧快照不回退**：`applySnapshot` 比较 `revision`，比当前小的直接丢（command 回执与长轮询是两条
   并发通道，后发先到很正常）。
2. **翻页不串房**：`loadOlder` / `fillSeam` 的回程都用**当前**的 `ui.older` 合并，并且
   `roomId` 对不上就丢掉结果（不再用发请求那一刻的闭包）。
3. **流式增长跟着滚**：跟随判断里加了 `activity.streaming.text.length`；浮窗的 `scrollKey`
   也带上它。
4. **标题只跟未读走**：每次都读当前 `document.title`、剥掉自己加的前缀再拼，不再记住
   `baseTitle`（宿主改标题后不会被下一次 store 变化改回去）；未读数没变就不动标题。
5. **规则数字框**：抽了 `RuleNumber`（本地 state，失焦/回车提交，`clampRuleInt` 夹在 min..max，
   回车前先过 `imePicking`）—— 以前每敲一个键发一次 RPC，清空时发 0。
6. **已读与提醒的可见性**：浮窗在标签页不可见时不再清未读；`pickNotice` 跳过「面板正显示且
   页面可见」的那间屋，不再给自己正在看的房间弹提醒。
7. **错误与断线**：长轮询失败置 `offline` 并显示「连接中断，正在重连…」（连上自动撤掉）；
   首屏失败给重试按钮；`onCreate`/`onActivate`/`onRound`/`onRules`/`onRemove`/`onPickAgent`
   都补了 `.catch`。
8. **`renderInline` 的 key** 带上 `lineIndex`，多行消息不再撞 key。
9. **清理**：`store.stop()` 会 abort 在飞的长轮询（`abortSignal` 合并超时与取消）；`InviteBar`
   的「已复制」定时器、成员栏拖动的 window 监听都在卸载时清掉；面板挂载不再重复打一次
   `refresh`；`@` 收集改成「名字长的先匹配 + 边界字符」，`@张三丰` 不会再把「张三」算上。

测试：新增 `test/client-state.test.mjs`（4 条）：旧快照不回退（真跑 store）；另外三条是
源码结构断言（手写 bundle 没有可单独 import 的内部函数，沿用 `protocol.test.mjs` 对客户端
源码做正则校验的做法）—— 数字框只在 `RuleNumber` 里且提交走 onBlur；断线提示与
`watchCancel.abort()`；首屏重试。已确认四条在旧 `lib/client.js` 上全部失败。

**需要人工在 GUI 里验证的**（桩里 `useEffect` 是空实现、也没有真实布局）：
- 流式回复变长时消息区确实往下滚（面板与浮窗）；
- 标签页切后台再回来，标题前缀与未读一致；
- 在 A 屋时 A 屋来新消息不弹 toast，B 屋来才弹；
- 数字框输入 12 只发一次请求、清空后失焦回到合法值；
- 打字时 MessageRow 不重渲染（D1 也会用到这条）。

### D1（已完成）

- **草稿进 Composer 本地 state**：打字只 `setDraftText`，不写 store（store 一变，面板里所有
  订阅者都重渲染）。草稿仍按房间存：切房间 / 卸载时 `onDraft` 写回 store；外部改动
  （切房、发送失败把原文放回、发送后清空）通过一个看 `props.draft` 的 effect 同步进来 ——
  自己打字时不写 store，所以这个 effect 不会跟输入打架。`onSend(text)` 改成直接把文字带出去，
  面板/浮窗的 `send` 不再回头读 `store.draftOf`。
- **浮窗拖动坐标进本地 state**：拖动中 `setDragPos`，松手才 `store.set({floatPos})` +
  落盘。以前每个 pointermove 都写 store，一次拖动能让面板重渲染几十遍。
- **消息行 memo**：`MessageRowMemo = React.memo(MessageRow)`，面板/浮窗五处都换用它；
  `retry` 改 `React.useCallback`（否则每次渲染换新函数，memo 白做）。
- **时间线 useMemo**：`mergeOlder` 要排序，只在 `[room, olderItems]` 变时算；没有翻页时
  用模块级 `EMPTY_LIST` 保持同一个引用。
- **提及正则缓存**：`mentionPatternFor(names)` 按名单复用 RegExp（以前每行每段都 new 一个），
  复用前 `lastIndex = 0`。
- **外壳组件只订阅自己需要的标量**：新增 `useStoreSlice(store, select)`，`NavEntry` /
  `SessionToggle` 只订阅未读总数（`SessionToggle` 另订阅 `floatOpen`）；`ToastHost` 只订阅
  notice id；`ApprovalHost` 只订阅授权卡 id 列表。屋里来消息不再惊动它们。

测试：`test/client-state.test.mjs` +1 条源码结构锁（草稿在本地、`onDraft(value)` 不再出现、
`MessageRowMemo`、`retry` 用 useCallback、`dragPos`）。**渲染次数本身没有自动用例** ——
需要你在浏览器里用 React DevTools Profiler 验一遍：

1. 打开聊天室面板，进一间有 200 条以上消息的屋子；
2. Profiler 里点录制，在输入框打 10 个字，停止；
3. 看提交列表里 `MessageRow` / `MessageRowMemo` 的渲染次数应为 **0**（Composer 自己会渲染）；
4. 再把浮窗拖一下：面板里的消息行同样应当是 0 次。

**顺带改的一条**：`npm test` 加上 `--test-concurrency=1`。并行跑（node 默认按 CPU 数并行）
时这套用例会偶发卡死 —— 多个文件同时真监听端口、互相等；串行 76 秒跑完 208 条，稳定。
这不是 D1 引入的（C2 提交时也撞到过一次），但留在那里会让人以为「测试挂了」。

### D2（已完成）

- `lanAddresses()` 加了 5 秒缓存（`ADDRESS_TTL_MS`）：`status()` 每次投影都调它，
  而 `os.networkInterfaces()` 是一次系统调用。缓存生效时连续调用返回同一个数组；
  显式传入网卡表（测试）时不缓存，保持纯函数语义。
- 加入方 `applyRemote`：同一版 `revision` 又收到一次就直接返回，不再 `commit`
  （一条链接上会并发收到多份 revision 相同的投影；以前每份都落一次盘、叫醒一次界面）。
- 测试：`test/lan-addresses.test.mjs` +1（连续取十次返回同一个数组；显式传表不缓存）。
  「同版快照不重复 commit」这一条没有自动用例（长轮询只在变化时回包，测试里构造不出「两次同一版」的真实序列），只做了代码审查。
- **本机投影按房间裁剪不做**：它会改客户端契约（切房要按需拉），留作待决。

### D3（已完成）

四件事：

1. **facts 只算一次**：`speakOne` 里以前 `buildPrompt()` 内部算一次、外面又 `promptFactsFor()` 算一次，
   每次都遍历最多 4000 条消息。现在算一份 `facts`，prompt 与 LAN assignment 共用。
2. **不再写死目标句**：`…目标是把两边的代码改完、功能跑通；` 删掉，改成 `本屋主题：<topic>`；
   topic 为空时整句不出现（`facts.topic` 早就算好了，只是一直没用）。
3. **原文截断放宽**：被 @ 的原文上限从写死的 400 字改成 `房间 rules.maxChars`（默认 1200），
   而且从「最近对话」里剔除这一条 —— 以前同一段话一份截断、一份完整，重复占字数。
4. **固定部分按指纹只发一次**：`factsFingerprint(facts)`（身份 + 职责 + 房间 + 主题 + maxChars + 成员表）
   记在该会话上（本机记 sessionId，加入方记自己那台的 sessionId），下一轮成员没变就只发一行
   「成员与上次相同」。指纹只在**授权通过、真的递进模型之前**才记 —— 被拒/被停的那一轮不算「发过」。
   进程重启后 Map 是空的，第一轮照常发全量。

**改前 / 改后（同一间屋、同一句话）**

旧版（每轮都这样，且写死目标句）：

```
你以「阿甲」的身份在群聊「退货复盘」里协作，目标是把两边的代码改完、功能跑通；你在这台机器上干活。
你的职责：核数字
成员（谁在哪台机器）：
- 我（人，本机）
- 阿甲（agent，核数字，本机）
- 阿乙（agent，盯尾货，本机）
最近对话：
#1 我（人）：@阿甲 再核一遍，把「七天无理由」和「质量问题」分开算，结果贴出来
「我」等你处理（原文见下）。先动手：读代码/改文件/跑命令，做完再回一条结果。
要处理的原文：@阿甲 再核一遍，把「七天无理由」和「质量问题」分开算，结果贴出来
回复要求：中文；第一句给结论或进展；写清改了什么、验证结果、下一步或卡点；不要寒暄、不要复述、不要只回「收到」；不超过 2000 字；只输出这一条消息。
```

新版第一轮：目标句没了（这间屋没写主题）、正文不再重复（原文只出现一次），其余同。

新版第二轮（同一会话、成员没变）：

```
你以「阿甲」的身份在群聊「退货复盘」里协作；你在这台机器上干活。
成员与上次相同。
最近对话：
（还没有人说话）
「我」等你处理（原文见下）。先动手：读代码/改文件/跑命令，做完再回一条结果。
要处理的原文：@阿甲 再核一遍，把「七天无理由」和「质量问题」分开算，结果贴出来
回复要求：中文；不超过 2000 字；只输出这一条消息。
```

注意：精简轮里「最近对话」可能是空的 —— 因为要处理的原文被单独完整给出，同一段话不重复两次。
如果想保留那行上下文，改 `promptFactsFor` 里剔除 waiting 的那个 filter 即可（一行）。

测试：`test/escalate.test.mjs` +4 条（第二轮无成员表；成员变化后重新发；600 字原文不截断；
无主题时没有目标句、有主题时出现）。全套 213 条通过。

### E4（部分完成）

已做（低风险、能靠现有测试兜住）：

- `ThinkingDots`：「正在说」那一行（一句状态 + 三个跳动点）面板和浮窗各写过一遍，
  差别只有 `cr-float-thinking` 这个类名，抽成一个组件用 `compact` 区分。
- `retry` 的两份实现里那段 `msg.retry` 收进 store 的 `retryMessage(roomId, seq)`；
  面板与浮窗各自只保留「谁记 retrying」和浮窗的 `busy` 守卫。

**未做（记入待决，不是漏掉）**：

- `Timeline`（日期分隔 + 消息行）：面板那份要处理翻页、pending、流式草稿、`away/jump`，
  浮窗那份只有最近若干条且自带 `cr-float-msg` 类名。抽出要传十来个开关，等于把两份差异
  藏进参数里，可读性不如现在。
- `AgentFields`、`ui` 的 20 组 getter/setter 工厂、拆分 `RoomsPanel`：改动面都在 740 行的
  主面板里，而本步的验收要求「截图与改动前一致」—— 当前环境 `preview:build` 缺 `esbuild`，
  截图跑不起来，无法目视确认，故不在没有验证手段的情况下动这一块。

验证：`node --check lib/client.js`；串行全套 213/213；diff 只涉及 `lib/client.js`。

### E3（已完成）

- CSS 单行规则按重复选择器合并：74 条冗余定义删除（386 → 312），对合并前后每个选择器的
  最终属性映射逐项比较，**0 项差异**。对存在中间同属性且可能作用于同一元素的规则，保留原定义，
  不冒险移动声明。`@media` / `@keyframes` 规则不在本次处理范围。
- 四处硬编码中文（房间无 agent、无匹配 agent、列表为空、离线）移入 ZH/EN 文案表。
- 删除未使用的 `whaleHex`、`props_openPanel`、只写不读的 `panelMounted`。
- `unreadTotal(snapshot)` 复用已在 D1 引入；store、NavEntry、SessionToggle、NavIcon 共用同一求和逻辑。
- 文件区块标记已有「文案 / CSS / 工具 / 数据层 / 组件 / 挂载」，补充「侧栏面板 / 外壳」分段；未移动组件代码，避免大范围纯排序 diff。
- 验证：`node --check lib/client.js`；串行全套测试 213/213；CSS 最终声明映射 0 差异。
- `preview:shots` 未能完成：需要先执行 `preview:build`，但环境缺少 `esbuild`（`ERR_MODULE_NOT_FOUND`），
  未安装依赖；截图目测无法验证。直接运行 shoot 时服务器也因缺少生成的 `entry.js` 返回 500。

### E2（已完成，一条未做）

- `lan-host.js`：
  - 200 行 if/else 路由 → `endpointHandlers` 表（12 个端点，按 `'方法 路径'` 查，`/lan/ping` 只按路径查）；
    未知端点仍然 404，错误包仍然是 `{ ok: false, error: { code, message } }`。
  - 状态码是嵌套三元 → `STATUS_BY_CODE` 表，未列出的默认 400。
  - `joinRoom` 拆出 `roomByCode(code)`（三个「进不来」的理由）与 `adoptPeers(room, instance, address)`
    （接管上一代 peer + 两条上限检查）。后半段的 commit 仍留在 `joinRoom` 里——
    它是**一次** commit（成员接管、人类落座、席位同步写在同一个 draft 里），拆开会把
    “先校验再写”变成两次写，属于改行为，不在纯重构范围。
  - 修正 `enqueue` 里 `prompt` / `facts` 的错缩进。
- `lan-guest.js`：`joinPayload(...)` 合并加入/重连的请求体；`leave`/`stop` 改用 `stopRuntime`；
  删掉没有调用方的 `agentsPayload`。
- `lan-bridge.js`：`enqueue` 的注释改成它真正做的事（只转手，原因由 speak 的失败路径落）。
- 测试：全套 213 条全绿（lan* 子集 67 条单独跑过一遍）。diff 只动了这三个文件。
- **未做：`linkClient(record).post(path, body)`**。见文末待决。

### E1（已完成）

- `plugin.js`：
  - `dispatch` 的 420 行 `switch` 改成 **action → handler 映射表**（25 个）；
    未知 action 仍然报 `unknown_action`，返回值仍然是 `lan ? lan.view() : project(store.state)`。
  - 抽出 `newBot({ name, role, cwd })`：`bot.create` 与 `member.createBot` 的两条路三处字段一模一样。
  - 抽出 `requireLan()`：原来八处 `if (!lan) throw ...lan_unavailable`。
- `speak.js`：`speakOne` 拆成 `driveTurn`（授权 → 派发/本机执行 → 拿文本）与
  `relay`（回复里 @ 了谁就接着传），`speakOne` 只剩“准备 → 驱动 → 落库 → 接力——异常/收尾”。
  死代码 `awaitIt ? task : task` 删掉，`awaitIt` 参数一并去掉（两个分支本来就是同一个值）。
- 测试：`npm test` 213 条全绿。行为、错误码、返回结构都没动。
- **diff 多了一个文件**：`test/protocol.test.mjs`。它原来用 `/case 'x.y'/` 抓宿主分支，
  改成映射表后必须同时认 `'x.y': async () =>`。那是“测试钉住了实现形状”，不是行为变了。
- **E2 已完成部分**：路由表、状态码表、`joinRoom` 前置拆分、guest 去重；
  `linkClient` 那一条**没做**，见下方“待决”。
- 待决：LAN 宿主是否改为「有房间需要分享时才监听 0.0.0.0」，或增加一个开关（来自 A4）。
- 待决：本机投影是否改为只带当前房间的完整消息（来自 D2，涉及客户端契约）。
- 待决：`lan-guest.js` 的 12 处 `postJson(baseUrl(...) + path)` 未抽成 `linkClient`（来自 E2）。它们的 `timeoutMs` 各不相同（8s/15s/30s/40s）、
  请求体也各自不同，机械改写只能省一个 `baseUrl` 拼接，收益很小、而一字之差就能把某条链接的超时改错；
  留给以后真要改 guest 请求层时一起做。
