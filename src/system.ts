export interface ReactiveNode {
	deps?: Link;
	depsTail?: Link;
	subs?: Link;
	subsTail?: Link;
	flags: ReactiveFlags;
}

// ReactiveNode：表示一个反应性节点，可以是 signal、computed 或 effect
// - `deps` / `depsTail`：该节点作为订阅者（sub）时，指向它依赖的依赖项链（dep->sub 的 Link 链表）
// - `subs` / `subsTail`：该节点作为依赖项（dep）时，指向订阅者链（同样是 Link 链表）
// - `flags`：节点当前的状态位（是否脏、是否正在被观察、是否可变等）

export interface Link {
	version: number;
	dep: ReactiveNode;
	sub: ReactiveNode;
	prevSub: Link | undefined;
	nextSub: Link | undefined;
	prevDep: Link | undefined;
	nextDep: Link | undefined;
}

// Link：连接一个 dep（依赖项）和一个 sub（订阅者）的结构。
// 它同时位于两个链表中：dep.subs（dep 的订阅者链）和 sub.deps（sub 的依赖链），
// 并通过 prev/next 指针双向链接，便于 O(1) 插入与删除。
// `version` 用于标记依赖建立时的 cycle/version，避免重复或过时链接。

interface Stack<T> {
	value: T;
	prev: Stack<T> | undefined;
}

// 简单栈结构，用于深度优先遍历时保存回溯信息（手写小栈以避免递归）

export const enum ReactiveFlags {
	None = 0,
	Mutable = 1,
	Watching = 2,
	RecursedCheck = 4,
	Recursed = 8,
	Dirty = 16,
	Pending = 32,
}

// Flags 含义简要：
// - Mutable: 节点可以/正在被更新（例如 signal 的 pending->current 合并或 computed 正在计算）
// - Watching: 有外部订阅者在“观察”该节点（例如 effect/computed 正在读取它）
// - RecursedCheck/Recursed: 用于处理递归传播与避免重复传播的中间标记
// - Dirty: 节点值已经变更，需要合并/重新计算
// - Pending: 节点被标记为可能需要更新，但尚未确定（用于批量脏检查）

export function createReactiveSystem({
	update,
	notify,
	unwatched,
}: {
	update(sub: ReactiveNode): boolean;
	notify(sub: ReactiveNode): void;
	unwatched(sub: ReactiveNode): void;
}) {
	return {
		link,
		unlink,
		propagate,
		checkDirty,
		shallowPropagate,
	};

	// 返回一组用于管理依赖图的函数：link/unlink/propagate/checkDirty/shallowPropagate
	// `update`/`notify`/`unwatched` 为上层系统注入的回调，用于在节点被更新/通知/无订阅时执行额外逻辑

	function link(dep: ReactiveNode, sub: ReactiveNode, version: number): void {
		const prevDep = sub.depsTail;
		if (prevDep !== undefined && prevDep.dep === dep) {
			return;
		}

		// link：将 dep 与 sub 建立双向连接（在它们各自的链表中插入一个 Link 节点）。
		// 为了高效，此处尝试复用尾部与相邻位置的判断以避免重复创建相同连接。
		// `version`（通常为 cycle）用于标记链接的“当前版本”，上层可以借此跳过重复链接。
		const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
		if (nextDep !== undefined && nextDep.dep === dep) {
			nextDep.version = version;
			sub.depsTail = nextDep;
			return;
		}
		const prevSub = dep.subsTail;
		if (prevSub !== undefined && prevSub.version === version && prevSub.sub === sub) {
			return;
		}
		const newLink
			= sub.depsTail
			= dep.subsTail
			= {
				version,
				dep,
				sub,
				prevDep,
				nextDep,
				prevSub,
				nextSub: undefined,
			};
		if (nextDep !== undefined) {
			nextDep.prevDep = newLink;
		}
		if (prevDep !== undefined) {
			prevDep.nextDep = newLink;
		} else {
			sub.deps = newLink;
		}
		if (prevSub !== undefined) {
			prevSub.nextSub = newLink;
		} else {
			dep.subs = newLink;
		}
	}

	function unlink(link: Link, sub = link.sub): Link | undefined {
		const dep = link.dep;
		const prevDep = link.prevDep;
		const nextDep = link.nextDep;
		const nextSub = link.nextSub;
		const prevSub = link.prevSub;
		if (nextDep !== undefined) {
			nextDep.prevDep = prevDep;
		} else {
			sub.depsTail = prevDep;
		}

		// unlink：移除一个 Link，从 sub.deps 与 dep.subs 两个链表中断开连接。
		// 如果移除导致 dep 的订阅者链为空，会回调 `unwatched(dep)` 以通知上层清理或切换状态。
		if (prevDep !== undefined) {
			prevDep.nextDep = nextDep;
		} else {
			sub.deps = nextDep;
		}
		if (nextSub !== undefined) {
			nextSub.prevSub = prevSub;
		} else {
			dep.subsTail = prevSub;
		}
		if (prevSub !== undefined) {
			prevSub.nextSub = nextSub;
		} else if ((dep.subs = nextSub) === undefined) {
			unwatched(dep);
		}
		return nextDep;
	}

	function propagate(link: Link): void {
		let next = link.nextSub;
		let stack: Stack<Link | undefined> | undefined;

		// propagate：从一个起始 Link 开始，向订阅者树传播“脏/待更新”状态。
		// 实现采用显式栈 + 指针遍历，以便在遇到子订阅者自身还有子订阅者时深入处理并回溯。
		// 关键逻辑：根据 sub.flags 的组合决定对该 sub 的处理，并在需要时调用上层的 `notify(sub)` 将其加入通知队列。
		top: do {
			const sub = link.sub;
			let flags = sub.flags;

			if (!(flags & (ReactiveFlags.RecursedCheck | ReactiveFlags.Recursed | ReactiveFlags.Dirty | ReactiveFlags.Pending))) {
				sub.flags = flags | ReactiveFlags.Pending;
			} else if (!(flags & (ReactiveFlags.RecursedCheck | ReactiveFlags.Recursed))) {
				flags = ReactiveFlags.None;
			} else if (!(flags & ReactiveFlags.RecursedCheck)) {
				sub.flags = (flags & ~ReactiveFlags.Recursed) | ReactiveFlags.Pending;
			} else if (!(flags & (ReactiveFlags.Dirty | ReactiveFlags.Pending)) && isValidLink(link, sub)) {
				sub.flags = flags | (ReactiveFlags.Recursed | ReactiveFlags.Pending);
				flags &= ReactiveFlags.Mutable;
			} else {
				flags = ReactiveFlags.None;
			}

			if (flags & ReactiveFlags.Watching) {
				// 如果当前订阅者正被观察（Watching），交由上层决定如何通知（加入 effect 队列）
				notify(sub);
			}

			if (flags & ReactiveFlags.Mutable) {
				const subSubs = sub.subs;
				if (subSubs !== undefined) {
					const nextSub = (link = subSubs).nextSub;
					if (nextSub !== undefined) {
						stack = { value: next, prev: stack };
						next = nextSub;
					}
					continue;
				}
			}

			if ((link = next!) !== undefined) {
				next = link.nextSub;
				continue;
			}

			while (stack !== undefined) {
				link = stack.value!;
				stack = stack.prev;
				if (link !== undefined) {
					next = link.nextSub;
					continue top;
				}
			}

			break;
		} while (true);
	}

	function checkDirty(link: Link, sub: ReactiveNode): boolean {
		let stack: Stack<Link> | undefined;
		let checkDepth = 0;
		let dirty = false;

		// checkDirty：从一个依赖 Link 开始，检查并递归地决定某个订阅者（sub）是否真的“脏”需要重新计算。
		// 这个函数会在 `flags` 标记为 Pending 时被调用，目的是最小化不必要的重新计算：
		// - 遇到 Mutable|Dirty 的 dep 时，调用上层的 `update(dep)`（比如 updateComputed/updateSignal）以合并或重新计算
		// - 如果某个依赖尚为 Mutable|Pending，则会深入其依赖（递归）以判断最终是否脏
		// 返回值：布尔值表示是否最终判定为脏。
		top: do {
			const dep = link.dep;
			const flags = dep.flags;

			if (sub.flags & ReactiveFlags.Dirty) {
				// 目标本身已是 Dirty
				dirty = true;
			} else if ((flags & (ReactiveFlags.Mutable | ReactiveFlags.Dirty)) === (ReactiveFlags.Mutable | ReactiveFlags.Dirty)) {
				// 依赖可更新且确实脏，调用上层 update（例如 computed/updateSignal）执行合并/重新计算
				if (update(dep)) {
					const subs = dep.subs!;
					if (subs.nextSub !== undefined) {
						// 若 dep 有多个订阅者，进行浅传播通知它们
						shallowPropagate(subs);
					}
					dirty = true;
				}
			} else if ((flags & (ReactiveFlags.Mutable | ReactiveFlags.Pending)) === (ReactiveFlags.Mutable | ReactiveFlags.Pending)) {
				// 依赖处于待定态，需要深入其 deps 链继续判定
				if (link.nextSub !== undefined || link.prevSub !== undefined) {
					stack = { value: link, prev: stack };
				}
				link = dep.deps!;
				sub = dep;
				++checkDepth;
				continue;
			}

			if (!dirty) {
				const nextDep = link.nextDep;
				if (nextDep !== undefined) {
					link = nextDep;
					continue;
				}
			}

			while (checkDepth--) {
				const firstSub = sub.subs!;
				const hasMultipleSubs = firstSub.nextSub !== undefined;
				if (hasMultipleSubs) {
					link = stack!.value;
					stack = stack!.prev;
				} else {
					link = firstSub;
				}
				if (dirty) {
					if (update(sub)) {
						if (hasMultipleSubs) {
							shallowPropagate(firstSub);
						}
						sub = link.sub;
						continue;
					}
					dirty = false;
				} else {
					sub.flags &= ~ReactiveFlags.Pending;
				}
				sub = link.sub;
				const nextDep = link.nextDep;
				if (nextDep !== undefined) {
					link = nextDep;
					continue top;
				}
			}

			return dirty;
		} while (true);
	}

	function shallowPropagate(link: Link): void {
		// shallowPropagate：对一个 dep 的直接订阅者进行浅层传播。
		// 如果某个订阅者是 Pending（并非已 Dirty），把它升级为 Dirty，并在它正被 Watching 时立即 notify。
		do {
			const sub = link.sub;
			const flags = sub.flags;
			if ((flags & (ReactiveFlags.Pending | ReactiveFlags.Dirty)) === ReactiveFlags.Pending) {
				sub.flags = flags | ReactiveFlags.Dirty;
				if ((flags & (ReactiveFlags.Watching | ReactiveFlags.RecursedCheck)) === ReactiveFlags.Watching) {
					notify(sub);
				}
			}
		} while ((link = link.nextSub!) !== undefined);
	}

	function isValidLink(checkLink: Link, sub: ReactiveNode): boolean {
		let link = sub.depsTail;
		while (link !== undefined) {
			if (link === checkLink) {
				return true;
			}
			link = link.prevDep;
		}
		return false;
	}
}

// 总结：
// 该模块负责管理依赖图的建立（link/unlink）与变更传播（propagate/checkDirty/shallowPropagate），
// 并通过回调把具体的“更新计算/通知/无订阅”操作委托给上层实现（例如 src/index.ts 中的 signal/computed/effect 逻辑）。
