// 核心导入：创建底层反应系统的构建块与标记位类型
import { createReactiveSystem, ReactiveFlags, type ReactiveNode } from './system.js';

// 表示一个 effect（副作用）节点，包含要执行的函数
interface EffectNode extends ReactiveNode {
	fn(): void;
}

// 表示一个 computed 节点：缓存 `value` 并通过 `getter` 计算。
// `getter` 可选接收上一个值以便做增量计算。
interface ComputedNode<T = any> extends ReactiveNode {
	value: T | undefined;
	getter: (previousValue?: T) => T;
}

// 表示一个 signal 节点：维护 `currentValue`（已生效值）和 `pendingValue`（写入但尚未合并的值）
interface SignalNode<T = any> extends ReactiveNode {
	currentValue: T;
	pendingValue: T;
}

// 运行时状态
// `cycle`：用于记录当前遍历/更新代数，帮助避免重复链接与做脏检查
// `batchDepth`：批处理深度，>0 时写入推迟 flush
// `notifyIndex`/`queuedLength`：通知队列的读写索引
// `activeSub`：当前正在建立依赖的订阅者（computed 或 effect）
let cycle = 0;
let batchDepth = 0;
let notifyIndex = 0;
let queuedLength = 0;
let activeSub: ReactiveNode | undefined;

// 通知队列（存放待执行的 effect），以及从底层创建的系统操作
const queued: (EffectNode | undefined)[] = [];
const {
	link,
	unlink,
	propagate,
	checkDirty,
	shallowPropagate,
} = createReactiveSystem({
	update(node: SignalNode | ComputedNode): boolean {
		if (node.depsTail !== undefined) {
			return updateComputed(node as ComputedNode);
		} else {
			return updateSignal(node as SignalNode);
		}
	},
	// notify: 当某个订阅者需要被加入通知队列时调用
	notify(effect: EffectNode) {
		let insertIndex = queuedLength;
		let firstInsertedIndex = insertIndex;

		do {
			queued[insertIndex++] = effect;
			effect.flags &= ~ReactiveFlags.Watching;
			effect = effect.subs?.sub as EffectNode;
			if (effect === undefined || !(effect.flags & ReactiveFlags.Watching)) {
				break;
			}
		} while (true);

		queuedLength = insertIndex;

		while (firstInsertedIndex < --insertIndex) {
			const left = queued[firstInsertedIndex];
			queued[firstInsertedIndex++] = queued[insertIndex];
			queued[insertIndex] = left;
		}
	},
	// unwatched: 当某个订阅者不再被观看（脱离订阅关系）时的回调
	unwatched(node) {
		if (!(node.flags & ReactiveFlags.Mutable)) {
			effectScopeOper.call(node);
		} else if (node.depsTail !== undefined) {
			node.depsTail = undefined;
			node.flags = ReactiveFlags.Mutable | ReactiveFlags.Dirty;
			purgeDeps(node);
		}
	},
});

export function getActiveSub(): ReactiveNode | undefined {
	return activeSub;
}

// 返回当前正在建立依赖的订阅者（computed/effect），供外部系统或测试读取

export function setActiveSub(sub?: ReactiveNode) {
	const prevSub = activeSub;
	activeSub = sub;
	return prevSub;
}

// 设置并返回之前的 activeSub（用于在执行 getter/副作用时临时切换当前订阅者）

export function getBatchDepth(): number {
	return batchDepth;
}

export function startBatch() {
	++batchDepth;
}

export function endBatch() {
	if (!--batchDepth) {
		flush();
	}
}

// startBatch/endBatch：合并多个写操作到同一批次，避免重复 flush

export function isSignal(fn: () => void): boolean {
	return fn.name === 'bound ' + signalOper.name;
}

export function isComputed(fn: () => void): boolean {
	return fn.name === 'bound ' + computedOper.name;
}

export function isEffect(fn: () => void): boolean {
	return fn.name === 'bound ' + effectOper.name;
}

export function isEffectScope(fn: () => void): boolean {
	return fn.name === 'bound ' + effectScopeOper.name;
}

// 辅助识别函数：通过绑定后的函数名判断一个函数是否为 signal/computed/effect/effectScope

export function signal<T>(): {
	(): T | undefined;
	(value: T | undefined): void;
};
export function signal<T>(initialValue: T): {
	(): T;
	(value: T): void;
};
export function signal<T>(initialValue?: T): {
	(): T | undefined;
	(value: T | undefined): void;
} {
	return signalOper.bind({
		currentValue: initialValue,
		pendingValue: initialValue,
		subs: undefined,
		subsTail: undefined,
		flags: ReactiveFlags.Mutable,
	}) as () => T | undefined;
}

// `signal`：创建一个可读/可写的响应式信号。
// 返回的函数同时作为 getter（无参）与 setter（传入一个值）使用。

export function computed<T>(getter: (previousValue?: T) => T): () => T {
	return computedOper.bind({
		value: undefined,
		subs: undefined,
		subsTail: undefined,
		deps: undefined,
		depsTail: undefined,
		flags: ReactiveFlags.None,
		getter: getter as (previousValue?: unknown) => unknown,
	}) as () => T;
}

// `computed`：基于 getter 创建一个带缓存的计算值。读取时会建立对其依赖的链接。

export function effect(fn: () => void): () => void {
	const e: EffectNode = {
		fn,
		subs: undefined,
		subsTail: undefined,
		deps: undefined,
		depsTail: undefined,
		flags: ReactiveFlags.Watching | ReactiveFlags.RecursedCheck,
	};
	const prevSub = setActiveSub(e);
	if (prevSub !== undefined) {
		link(e, prevSub, 0);
	}
	try {
		e.fn();
	} finally {
		activeSub = prevSub;
		e.flags &= ~ReactiveFlags.RecursedCheck;
	}
	return effectOper.bind(e);
}

// `effect`：注册一个副作用函数，首次执行时建立对依赖的订阅。返回一个可解绑的函数（绑定了 effect 节点）。

export function effectScope(fn: () => void): () => void {
	const e: ReactiveNode = {
		deps: undefined,
		depsTail: undefined,
		subs: undefined,
		subsTail: undefined,
		flags: ReactiveFlags.None,
	};
	const prevSub = setActiveSub(e);
	if (prevSub !== undefined) {
		link(e, prevSub, 0);
	}
	try {
		fn();
	} finally {
		activeSub = prevSub;
	}
	return effectScopeOper.bind(e);
}

// `effectScope`：创建一个仅用于组织依赖的空节点作用域，方便手动触发/清理。

export function trigger(fn: () => void) {
	const sub: ReactiveNode = {
		deps: undefined,
		depsTail: undefined,
		flags: ReactiveFlags.Watching,
	};
	const prevSub = setActiveSub(sub);
	try {
		fn();
	} finally {
		activeSub = prevSub;
		let link = sub.deps;
		while (link !== undefined) {
			const dep = link.dep;
			link = unlink(link, sub);
			const subs = dep.subs;
			if (subs !== undefined) {
				sub.flags = ReactiveFlags.None;
				propagate(subs);
				shallowPropagate(subs);
			}
		}
		if (!batchDepth) {
			flush();
		}
	}
}

// `trigger`：用于显式触发某个函数内读取到的订阅者（不会把该函数注册为长期 effect），常用于一次性触发场景。

function updateComputed(c: ComputedNode): boolean {
	++cycle;
	c.depsTail = undefined;
	c.flags = ReactiveFlags.Mutable | ReactiveFlags.RecursedCheck;
	const prevSub = setActiveSub(c);
	try {
		const oldValue = c.value;
		return oldValue !== (c.value = c.getter(oldValue));
	} finally {
		activeSub = prevSub;
		c.flags &= ~ReactiveFlags.RecursedCheck;
		purgeDeps(c);
	}
}

// updateComputed：在 computed 被标记为需要更新时调用。
// 作用：增加 cycle，临时设置为 activeSub 并执行 getter，比较新旧值，清理旧依赖。

function updateSignal(s: SignalNode): boolean {
	s.flags = ReactiveFlags.Mutable;
	return s.currentValue !== (s.currentValue = s.pendingValue);
}

// updateSignal：把 pendingValue 合并到 currentValue 并返回是否值发生改变。

function run(e: EffectNode): void {
	const flags = e.flags;
	if (
		flags & ReactiveFlags.Dirty
		|| (
			flags & ReactiveFlags.Pending
			&& checkDirty(e.deps!, e)
		)
	) {
		++cycle;
		e.depsTail = undefined;
		e.flags = ReactiveFlags.Watching | ReactiveFlags.RecursedCheck;
		const prevSub = setActiveSub(e);
		try {
			(e as EffectNode).fn();
		} finally {
			activeSub = prevSub;
			e.flags &= ~ReactiveFlags.RecursedCheck;
			purgeDeps(e);
		}
	} else {
		e.flags = ReactiveFlags.Watching;
	}
}

// run：执行 effect（位于通知队列中）。根据 flags 决定是否需要重新执行，并在执行期间重建依赖。

function flush(): void {
	try {
		while (notifyIndex < queuedLength) {
			const effect = queued[notifyIndex]!;
			queued[notifyIndex++] = undefined;
			run(effect);
		}
	} finally {
		while (notifyIndex < queuedLength) {
			const effect = queued[notifyIndex]!;
			queued[notifyIndex++] = undefined;
			effect.flags |= ReactiveFlags.Watching | ReactiveFlags.Recursed;
		}
		notifyIndex = 0;
		queuedLength = 0;
	}
}

// flush：按队列顺序运行所有被通知的副作用，并在结束后重置队列与标记位

function computedOper<T>(this: ComputedNode<T>): T {
	const flags = this.flags;
	if (
		flags & ReactiveFlags.Dirty
		|| (
			flags & ReactiveFlags.Pending
			&& (
				checkDirty(this.deps!, this)
				|| (this.flags = flags & ~ReactiveFlags.Pending, false)
			)
		)
	) {
		if (updateComputed(this)) {
			const subs = this.subs;
			if (subs !== undefined) {
				shallowPropagate(subs);
			}
		}
	} else if (!flags) {
		this.flags = ReactiveFlags.Mutable | ReactiveFlags.RecursedCheck;
		const prevSub = setActiveSub(this);
		try {
			this.value = this.getter();
		} finally {
			activeSub = prevSub;
			this.flags &= ~ReactiveFlags.RecursedCheck;
		}
	}
	const sub = activeSub;
	if (sub !== undefined) {
		link(this, sub, cycle);
	}
	return this.value!;
}

// computedOper：绑定到 computed 返回的函数上，负责按需计算、脏检查、建立对调用者的依赖链接，并返回缓存值。

function signalOper<T>(this: SignalNode<T>, ...value: [T]): T | void {
	if (value.length) {
		if (this.pendingValue !== (this.pendingValue = value[0])) {
			this.flags = ReactiveFlags.Mutable | ReactiveFlags.Dirty;
			const subs = this.subs;
			if (subs !== undefined) {
				propagate(subs);
				if (!batchDepth) {
					flush();
				}
			}
		}
	} else {
		if (this.flags & ReactiveFlags.Dirty) {
			if (updateSignal(this)) {
				const subs = this.subs;
				if (subs !== undefined) {
					shallowPropagate(subs);
				}
			}
		}
		let sub = activeSub;
		while (sub !== undefined) {
			if (sub.flags & (ReactiveFlags.Mutable | ReactiveFlags.Watching)) {
				link(this, sub, cycle);
				break;
			}
			sub = sub.subs?.sub;
		}
		return this.currentValue;
	}
}

// signalOper：绑定到 signal 返回的函数上。
// - 当传入参数时作为 setter：把值写入 pendingValue，标记脏并触发 propagate/flush
// - 无参数时作为 getter：若脏则合并 pending->current，并在 activeSub 存在时建立依赖，最后返回 currentValue

function effectOper(this: EffectNode): void {
	effectScopeOper.call(this);
}

// effectOper：解除 effect 的订阅/清理（绑定返回的函数用于手动清理 effect）

function effectScopeOper(this: ReactiveNode): void {
	this.depsTail = undefined;
	this.flags = ReactiveFlags.None;
	purgeDeps(this);
	const sub = this.subs;
	if (sub !== undefined) {
		unlink(sub);
	}
}

// effectScopeOper：用于清理一个作用域相关的依赖与订阅链

function purgeDeps(sub: ReactiveNode) {
	const depsTail = sub.depsTail;
	let dep = depsTail !== undefined ? depsTail.nextDep : sub.deps;
	while (dep !== undefined) {
		dep = unlink(dep, sub);
	}
}

// purgeDeps：从订阅者上移除所有依赖（在重新建立依赖或清理时使用）
