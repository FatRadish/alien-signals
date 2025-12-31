# Signal 完整实现流程（工程文档）

版本：v1.1.0  
更新：添加流程图与版本历史，补充实现细节（包含图示）

本文档描述 `alien-signals` 中 `signal` 的完整生命周期与内部实现要点，便于阅读 `src/index.ts` 与 `src/system.ts` 的代码。文档基于代码实现抽象，包含类型、getter/setter 流程、依赖建立、传播算法、批处理与示例。

## 概览

- `signal` 是一个兼具 getter / setter 的函数：无参调用为读取（getter），带 1 个参数为写入（setter）。
- 实现分为两层：
  - 上层（`src/index.ts`）负责节点类型（SignalNode/ComputedNode/EffectNode）和值的合并与业务回调（`updateSignal` / `updateComputed` / `notify` 等）。
  - 下层（`src/system.ts`）负责依赖图的管理：`link` / `unlink` / `propagate` / `checkDirty` / `shallowPropagate`。
- 写入先写入 `pendingValue`，再通过脏标记与传播在适当时机把 `pendingValue` 合并到 `currentValue`。

## 关键类型

- `SignalNode<T>`：
  - `currentValue: T`：已生效、对外返回的值。
  - `pendingValue: T`：写入时先放在这里，延后合并。
  - `subs` / `subsTail`：指向依赖此 signal 的订阅者链（Link）。
  - `flags`：`ReactiveFlags` 标记节点状态（Dirty、Pending、Watching、Mutable 等）。

- `ComputedNode<T>`：缓存 `value` 并有 `getter(previous?)` 用于计算；同时追踪它依赖的 `deps` 链。
- `EffectNode`：包含 `fn()`，其执行期间会成为 `activeSub`，从而在读取 signal 时建立依赖。

## 类型层面的参数限制

- 在 `src/index.ts` 中，`signalOper` 的签名为 `(...value: [T])`：这是用元组类型与 rest 参数组合，使 TypeScript 层面只允许 0 或 1 个参数（防止调用时传入多个参数）。运行时通过 `value.length` 区分 getter/ setter。

---

## 流程图（概览）

ASCII 示意：

Signal (s) --read--> Computed (c) --read--> Effect (e)
Signal (s) --write--> pendingValue -> propagate -> notify -> flush -> run effects

嵌入图（SVG）：

![Signal Flow](diagrams/signal_flow.svg)

（上图在 `docs/diagrams/signal_flow.svg`，可放大查看）

---

## 详细流程：setter（写）

1. 用户调用 `s(newVal)`，运行 `signalOper`，`value.length === 1`。
2. 将 `this.pendingValue = value[0]`。
3. 比较新旧 `pendingValue`：若不同，则设置 `this.flags = ReactiveFlags.Mutable | ReactiveFlags.Dirty`。
4. 若存在 `this.subs`（有订阅者），调用系统的 `propagate(subs)`：
   - `propagate` 会根据订阅者的 `flags` 决定是否将它们标记为 `Pending`/`Dirty`，并在需要时调用上层 `notify(sub)` 将 effect 加入通知队列。
   - `propagate` 采用显式栈遍历订阅者树，能处理多层依赖并避免无限递归。
5. 若当前不在批处理（`batchDepth === 0`），调用 `flush()`：
   - `flush()` 遍历通知队列，依序执行 `run(effect)`，`run` 会在执行期间把 `activeSub` 设为该 effect，从而在 effect 内的读取建立依赖。

注意：写操作仅改变 `pendingValue` 与状态标记，`currentValue` 在 `updateSignal`（或 later getter）时合并，保证批处理期间多次写以最后一次为准。

---

## 详细流程：getter（读）

1. 用户调用 `s()`，`signalOper` 进入读分支（`value.length === 0`）。
2. 若信号标记为 `Dirty`：调用 `updateSignal(this)`，其行为为：
   - 把 `pendingValue` 合并到 `currentValue`（`currentValue = pendingValue`），并返回是否值发生变化。
   - 若值变化且存在 `subs`，会调用 `shallowPropagate(subs)` 来通知直接订阅者升级为 `Dirty`。
3. 建立依赖链：检查当前 `activeSub`（可能为 computed 或 effect），若存在且处于可链接状态（其 flags 包含 `Mutable` 或 `Watching`），则调用 `link(this, activeSub, cycle)`。
   - `link` 在 `dep.subs` 与 `sub.deps` 上插入一个 `Link`，并使用 `version`（通常传 `cycle`）避免重复或过时链接。
4. 返回 `currentValue`（读取后的值）。

---

## 依赖建立（link）与断开（unlink）

- `link(dep, sub, version)`：在 `dep.subs` 和 `sub.deps` 两个链表中创建并连接一个 `Link` 对象。实现上做了多处小优化以避免重复插入（检查尾部与邻近节点）。
- `unlink(link, sub)`：双向移除 `Link` 并修正链表指针；如果移除后 `dep.subs` 为空，会回调 `unwatched(dep)` 让上层切换状态或清理。

---

## 传播算法（propagate / shallowPropagate / checkDirty）

- propagate(link)
  - 从某个 `Link`（即某个 dep -> sub 的连接）出发，深度优先遍历订阅者树，决定哪些订阅者需要被标记为 `Pending`、`Dirty` 或直接 `notify`（即加入 effect 队列）。
  - 使用 `flags`（`RecursedCheck` / `Recursed` / `Dirty` / `Pending` / `Watching` / `Mutable`）组合来避免重复传播和处理递归依赖。
  - 在遍历中遇到 `Mutable` 的订阅者，会深入其 `subs`（即订阅者的订阅者），并用栈保存回溯点。

- shallowPropagate(link)
  - 只对一个 dep 的直接订阅者做浅层传播：把 `Pending` 升级为 `Dirty`，并在订阅者正被 `Watching` 时立即 `notify`。

- checkDirty(link, sub)
  - 当一个订阅者被标记为 `Pending`，但上层需要知道它是否“真正脏”时会调用该函数。
  - 它会递归检查依赖链：对遇到的 `dep` 调用上层 `update(dep)`（上层实现是 `updateSignal` 或 `updateComputed`），并根据结果决定是否继续传播或最终返回 `dirty`。
  - 该逻辑能在 lazily evaluation 场景中避免不必要的计算。

---

## 批处理（batch）与 flush

- 使用 `startBatch()` / `endBatch()` 管理 `batchDepth`。写操作在批处理期间仍会标记 `pendingValue` 与 `flags`，但不会立刻调用 `flush()`，直到外层 `endBatch()` 把 `batchDepth` 归零。
- `flush()` 会顺序处理通知队列，执行 `run(effect)`；执行期间 `activeSub` 会被临时设置为当前 effect，从而在 effect 内的读取建立依赖。

---

## flags 说明（实用视角）

- `Mutable`：节点正在或可以被更新（合并 pending 或计算）。
- `Watching`：节点有外部读者/订阅者在观察（例如 effect/computed 正在读取）。
- `Dirty`：写入发生，等待合并为 current（或等待重新计算）。
- `Pending`：被 propagate 标记为“可能需更新”，但还需通过 `checkDirty` 确认。
- `RecursedCheck` / `Recursed`：内部用于处理递归传播、避免无限循环或重复通知的中间标记。

---

## 典型示例

```ts
const s = signal(0);
const c = computed(() => s() + 1);
effect(() => console.log('c=', c()));

s(1); // setter：pending=1 -> propagate -> notify effect -> flush -> effect 读取 c -> computed 读取 s -> update signal -> current=1 -> computed recompute -> effect 输出
```

## 注意点与陷阱

- 不要向 signal 传入多个参数（类型与实现均只支持 0 或 1 个参数）。
- 在批处理中多次写同一 signal，仅最后一次 `pendingValue` 会生效（合并逻辑）；但传播/notify 可能已标记订阅者为 Pending。
- 递归依赖/复杂拓扑通过 `Recursed`/`RecursedCheck` 与 `version`（cycle）避免重复传播，但复杂场景仍需小心设计以免逻辑混乱。

---

## 版本历史

- v1.1.0 (当前)
  - 添加流程图（SVG + ASCII）并扩展文档说明
  - 补充 propagate/checkDirty 的实现要点
- v1.0.0
  - 初始文档：信号 getter/setter、依赖建立与传播机制说明

如果你需要，我可以把本文件链接到 `README.md` 的“实现细节”部分，或把 SVG 图替换为更精细的图。
