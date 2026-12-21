import assert from "node:assert/strict";
import test from "node:test";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { installSidebar, invalidateSidebar, SIDEBAR_RAIL_COLUMNS } from "../lib/shell-sidebar-layout.ts";
import { sidebarPart, sidebarState, sidebarStatusBar } from "../lib/shell-sidebar.ts";

const theme = { fg: (_role: string, value: string) => value, bold: (value: string) => value };

// A pi-rust-shaped host: `tui.terminal` returns a fresh snapshot on every read,
// so sidebarStorage must fall back to the shared runtime host rather than keying
// state on a terminal object that never survives the next access.
function slotHost(mode = "fullscreen", columns = 160) {
	let mode_ = mode;
	let columns_ = columns;
	const tui = {
		get mode() { return mode_; },
		get terminal() { return { columns: columns_, rows: 40 }; },
		requestRender() {},
	} as unknown as TUI;
	return { tui, set mode(value: string) { mode_ = value; }, set columns(value: number) { columns_ = value; } };
}

// Each slot factory captures its own side/bottom component, mirroring how
// pi-rust hands a separate TUI handle to every registered slot.
function makeSlots() {
	let side: Component | undefined;
	let bottom: Component | undefined;
	let sideWidth: number | undefined;
	return {
		slots: {
			setSidePanel(factory?: () => Component, options?: { width: number }) { sideWidth = options?.width; side = factory?.(); },
			setBottomBar(factory?: () => Component) { bottom = factory?.(); },
		},
		get side() { return side; },
		get bottom() { return bottom; },
		get sideWidth() { return sideWidth; },
	};
}

// A pi-rust host that stores the factory and invokes it later, modeling a
// deferred registration where an older install's factory can run after a
// newer install has claimed the same host.
function deferredSlots() {
	let sideFactory: (() => Component) | undefined;
	let bottomFactory: (() => Component) | undefined;
	return {
		slots: {
			setSidePanel(factory?: () => Component, _options?: { width: number }) { sideFactory = factory; },
			setBottomBar(factory?: () => Component) { bottomFactory = factory; },
		},
		get sideFactory() { return sideFactory; },
		get bottomFactory() { return bottomFactory; },
		invokeSide(): Component | undefined { return sideFactory?.(); },
		invokeBottom(): Component | undefined { return bottomFactory?.(); },
	};
}

test("pi-rust slots show registered sections and collapse on a narrow terminal", () => {
	let columns = 160;
	let mode = "fullscreen";
	const tui = { get mode() { return mode; }, get terminal() { return { columns, rows: 40 }; }, requestRender() {} } as unknown as TUI;
	let side: Component | undefined;
	let bottom: Component | undefined;
	let sideWidth: number | undefined;
	const slots = {
		setSidePanel(factory?: () => Component, options?: { width: number }) {
			sideWidth = options?.width;
			side = factory?.();
		},
		setBottomBar(factory?: () => Component) { bottom = factory?.(); },
	};
	const original = { render: () => ["bottom fallback"], invalidate() {}, dispose() {} };
	const part = sidebarPart(tui, "todo", original, { render: () => ["TODO content"], invalidate() {} });
	const disposeStatus = sidebarStatusBar(tui, { render: () => ["STATUS BAR"], invalidate() {} });
	const uninstall = installSidebar(tui, theme, () => "auto", () => "split", () => "comfortable", slots);
	try {
		assert.equal(sideWidth, SIDEBAR_RAIL_COLUMNS);
		assert.ok(side);
		assert.ok(bottom);
		assert.match(side.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		assert.equal(sidebarState(tui).active, true);
		assert.deepEqual(part.render(), []);
		assert.deepEqual(bottom.render(columns), ["STATUS BAR"]);
		columns = 100;
		assert.deepEqual(side.render(SIDEBAR_RAIL_COLUMNS), []);
		assert.deepEqual(part.render(), ["bottom fallback"]);
		columns = 160;
		assert.match(side.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		mode = "regular";
		assert.deepEqual(side.render(SIDEBAR_RAIL_COLUMNS), []);
		assert.deepEqual(bottom.render(columns), []);
		assert.deepEqual(part.render(), ["bottom fallback"]);
	} finally {
		uninstall();
		part.dispose?.();
		disposeStatus();
	}
	assert.equal(side, undefined);
	assert.equal(bottom, undefined);
});

test("a disposed slot install does not disrupt a newer install's shared state", () => {
	const host = slotHost("fullscreen", 160);
	const a = makeSlots();
	const b = makeSlots();
	const original = { render: () => ["bottom fallback"], invalidate() {}, dispose() {} };
	const part = sidebarPart(host.tui, "todo", original, { render: () => ["TODO content"], invalidate() {} });
	const uninstallA = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", a.slots);
	const uninstallB = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", b.slots);
	try {
		assert.match(b.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		assert.deepEqual(part.render(), [], "the active newer install suppresses the bottom part");
		uninstallA();
		assert.deepEqual(part.render(), [], "disposing the older install must not unsuppress the newer owner's bottom part");
		assert.match(b.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/, "the newer owner's side still renders after the older install disposes");
		assert.equal(a.side, undefined, "the older install clears only its own side slot");
		assert.ok(b.side, "the newer install keeps its side slot");
	} finally {
		uninstallB();
		part.dispose?.();
	}
	assert.deepEqual(part.render(), ["bottom fallback"], "after the newest owner disposes, the bottom part paints again");
});

test("a late disposal through one shared slot host never clears the newer owner's components", () => {
	const host = slotHost("fullscreen", 160);
	// Both installs register against the SAME ctx.ui host: pi-rust stores one
	// side and one bottom component, overwriting on every registration and
	// clearing only when set(undefined) is called.
	const shared = makeSlots();
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, { render: () => ["TODO content"], invalidate() {} });
	const uninstallA = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", shared.slots);
	const sideA = shared.side;
	const bottomA = shared.bottom;
	const uninstallB = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", shared.slots);
	const sideB = shared.side;
	const bottomB = shared.bottom;
	try {
		assert.ok(sideB, "the newer install registers its side component");
		assert.notEqual(sideB, sideA, "the newer install replaces the older side component");
		assert.notEqual(bottomB, bottomA, "the newer install replaces the older bottom component");
		assert.match(sideB!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		uninstallA();
		assert.equal(shared.side, sideB, "the older install's disposal must not clear the newer owner's side component");
		assert.equal(shared.bottom, bottomB, "the older install's disposal must not clear the newer owner's bottom component");
		assert.match(shared.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/, "the newer owner's side component still renders after the older install disposes");
	} finally {
		uninstallB();
		part.dispose?.();
	}
	assert.equal(shared.side, undefined, "the newest owner's disposal clears the shared side slot");
	assert.equal(shared.bottom, undefined, "the newest owner's disposal clears the shared bottom slot");
});

test("a stale side component from a disposed install renders empty and the sole owner still clears its slot", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	sidebarPart(host.tui, "todo", { render: () => ["bottom"], invalidate() {}, dispose() {} }, { render: () => ["TODO content"], invalidate() {} });
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	const stale = slots.side!;
	uninstall();
	assert.deepEqual(stale.render(SIDEBAR_RAIL_COLUMNS), [], "a stale component from a disposed install paints nothing");
	assert.equal(slots.side, undefined, "a sole owner's disposal still clears its slot");
});

test("a stale side component's invalidate after dispose is inert", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	let invalidations = 0;
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom"], invalidate() {}, dispose() {} }, {
		render: () => ["TODO content"],
		invalidate() { invalidations++; },
	});
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	const stale = slots.side!;
	uninstall();
	stale.invalidate!();
	assert.equal(invalidations, 0, "a stale component's invalidate must not reach parts after its install disposes");
	part.dispose?.();
});

test("a stale side render from a disposed install does not unset the newer owner's active state", () => {
	const host = slotHost("fullscreen", 160);
	const a = makeSlots();
	const b = makeSlots();
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, { render: () => ["TODO content"], invalidate() {} });
	const uninstallA = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", a.slots);
	const staleSide = a.side!;
	const uninstallB = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", b.slots);
	try {
		assert.match(b.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		assert.equal(sidebarState(host.tui).active, true);
		uninstallA();
		assert.equal(sidebarState(host.tui).active, true, "disposing the older install keeps the newer owner active");
		staleSide.render(SIDEBAR_RAIL_COLUMNS);
		assert.equal(sidebarState(host.tui).active, true, "a stale side render must not unset the newer owner's active state");
		assert.deepEqual(part.render(), [], "the newer owner's footer stays suppressed");
	} finally {
		uninstallB();
		part.dispose?.();
	}
});

test("a stale bottom render from a disposed install does not unset the newer owner's active state", () => {
	const host = slotHost("fullscreen", 160);
	const a = makeSlots();
	const b = makeSlots();
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, { render: () => ["TODO content"], invalidate() {} });
	const uninstallA = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", a.slots);
	const staleBottom = a.bottom!;
	const uninstallB = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", b.slots);
	try {
		assert.match(b.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		assert.equal(sidebarState(host.tui).active, true);
		uninstallA();
		staleBottom.render(160);
		assert.equal(sidebarState(host.tui).active, true, "a stale bottom render must not unset the newer owner's active state");
		assert.deepEqual(part.render(), [], "the newer owner's footer stays suppressed");
	} finally {
		uninstallB();
		part.dispose?.();
	}
});

test("a deferred old slot factory does not unset the newer owner's active state", () => {
	const host = slotHost("fullscreen", 160);
	const shared = deferredSlots();
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, { render: () => ["TODO content"], invalidate() {} });
	const uninstallA = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", shared.slots);
	const staleFactory = shared.sideFactory!;
	const uninstallB = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", shared.slots);
	try {
		const sideB = shared.invokeSide()!;
		sideB.render(SIDEBAR_RAIL_COLUMNS);
		assert.equal(sidebarState(host.tui).active, true);
		uninstallA();
		const staleSide = staleFactory!();
		staleSide.render(SIDEBAR_RAIL_COLUMNS);
		assert.equal(sidebarState(host.tui).active, true, "a deferred old factory must not unset the newer owner's active state");
	} finally {
		uninstallB();
		part.dispose?.();
	}
});

test("a section rendered before the side factory mounts re-renders once the side attaches", () => {
	const host = slotHost("fullscreen", 160);
	const shared = deferredSlots();
	let renders = 0;
	// Like Gentle Shell's Status section: its digest tracks session state only,
	// while what it shows depends on whether the rail owns the host (attached).
	const part = sidebarPart(host.tui, "footer", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, {
		digest: () => "same",
		render: () => {
			renders++;
			return sidebarState(host.tui).ownsHost?.() ? ["STATUS", "INTEGRATIONS", "PERMISSION"] : ["STATUS"];
		},
		invalidate() {},
	});
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "top", () => "comfortable", shared.slots);
	try {
		// pi-rust may run the bottom factory first: the section renders unattached.
		shared.invokeBottom()!.render(160);
		const side = shared.invokeSide()!;
		const attachedRail = side.render(SIDEBAR_RAIL_COLUMNS).join("\n");
		assert.match(attachedRail, /INTEGRATIONS/, "the attached rail does not reuse the unattached section lines");
		assert.match(attachedRail, /PERMISSION/, "the attached rail shows the attached-only rows");
		const afterAttach = renders;
		side.render(SIDEBAR_RAIL_COLUMNS);
		assert.equal(renders, afterAttach, "an unchanged attached frame keeps reusing the section cache");
	} finally {
		uninstall();
		part.dispose?.();
	}
});

test("a superseded but not disposed stale render does not corrupt the newer owner when it fails", () => {
	const host = slotHost("fullscreen", 160);
	const a = makeSlots();
	const b = makeSlots();
	let shouldThrow = false;
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, {
		render: () => { if (shouldThrow) throw new Error("boom"); return ["TODO content"]; },
		invalidate() {},
	});
	const uninstallA = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", a.slots);
	const staleSide = a.side!;
	const uninstallB = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", b.slots);
	try {
		assert.match(b.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO content/);
		assert.equal(sidebarState(host.tui).active, true);
		shouldThrow = true;
		staleSide.render(SIDEBAR_RAIL_COLUMNS);
		assert.equal(sidebarState(host.tui).active, true, "a superseded stale render that fails must not unset the newer owner's active state");
	} finally {
		uninstallB();
		uninstallA();
		part.dispose?.();
	}
});

test("a digest change re-renders the slot side without re-registering the part", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	let label = "one";
	let renders = 0;
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom"], invalidate() {}, dispose() {} }, {
		digest: () => label,
		render: () => { renders++; return [`TODO ${label}`]; },
		invalidate() {},
	});
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	try {
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO one/);
		assert.equal(renders, 1);
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO one/);
		assert.equal(renders, 1, "an unchanged digest reuses the prepared rail");
		label = "two";
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO two/);
		assert.equal(renders, 2, "a digest change alone re-renders the section");
	} finally {
		uninstall();
		part.dispose?.();
	}
});

test("invalidateSidebar re-renders a no-digest part through the slot side", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	let label = "one";
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom"], invalidate() {}, dispose() {} }, {
		render: () => [`TODO ${label}`],
		invalidate() {},
	});
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	try {
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO one/);
		label = "two";
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO one/, "without a digest an unchanged frame reuses cached lines");
		invalidateSidebar(host.tui);
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO two/, "invalidateSidebar bumps the revision so the no-digest section re-renders");
	} finally {
		uninstall();
		part.dispose?.();
	}
});

test("a throwing rail part falls back to an empty side and the native footer", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	const original = { render: () => ["bottom fallback"], invalidate() {}, dispose() {} };
	const part = sidebarPart(host.tui, "todo", original, {
		render: () => { throw new Error("boom"); },
		invalidate() {},
	});
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	try {
		assert.deepEqual(slots.side!.render(SIDEBAR_RAIL_COLUMNS), [], "a throwing section hides the rail instead of crashing the host");
		assert.deepEqual(slots.bottom!.render(160), [], "the bottom slot stays empty after the failure");
		assert.deepEqual(part.render(), ["bottom fallback"], "the native footer keeps painting");
	} finally {
		uninstall();
		part.dispose?.();
	}
});

test("a failing rail frame does not leak the previous bottom status lines", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	let throwing = false;
	const disposeStatus = sidebarStatusBar(host.tui, { render: () => ["STATUS LINE"], invalidate() {} });
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} }, {
		render: () => { if (throwing) throw new Error("boom"); return ["TODO one"]; },
		invalidate() {},
	});
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	try {
		assert.match(slots.side!.render(SIDEBAR_RAIL_COLUMNS).join("\n"), /TODO one/);
		assert.match(slots.bottom!.render(160).join(""), /STATUS LINE/, "a successful frame populates the bottom status");
		throwing = true;
		invalidateSidebar(host.tui);
		assert.deepEqual(slots.bottom!.render(160), [], "a failing frame must not return the previous bottom status");
	} finally {
		uninstall();
		part.dispose?.();
		disposeStatus();
	}
});

test("bottom and hidden placements leave the rail empty and publish the right ownership", () => {
	for (const placement of ["bottom", "hidden"] as const) {
		const host = slotHost("fullscreen", 160);
		const slots = makeSlots();
		const part = sidebarPart(host.tui, "todo", { render: () => ["bottom fallback"], invalidate() {}, dispose() {} });
		const uninstall = installSidebar(host.tui, theme, () => placement, () => "split", () => "comfortable", slots.slots);
		try {
			assert.deepEqual(slots.side!.render(SIDEBAR_RAIL_COLUMNS), [], `${placement}: no rail at the bottom/hidden placement`);
			assert.equal(sidebarState(host.tui).active, false, `${placement}: the rail never activates`);
			assert.equal(sidebarState(host.tui).statusHidden?.(), placement === "hidden", `${placement}: statusHidden reflects only the hidden placement`);
			assert.deepEqual(part.render(), ["bottom fallback"], `${placement}: the native footer keeps painting`);
		} finally {
			uninstall();
			part.dispose?.();
		}
	}
});

test("the slot side keeps the rail column width and the gap from the conversation", () => {
	const host = slotHost("fullscreen", 160);
	const slots = makeSlots();
	const part = sidebarPart(host.tui, "todo", { render: () => ["bottom"], invalidate() {}, dispose() {} }, { render: () => ["TODO content"], invalidate() {} });
	const uninstall = installSidebar(host.tui, theme, () => "auto", () => "split", () => "comfortable", slots.slots);
	try {
		assert.equal(slots.sideWidth, SIDEBAR_RAIL_COLUMNS);
		const lines = slots.side!.render(SIDEBAR_RAIL_COLUMNS);
		assert.ok(lines.length > 0);
		for (const line of lines) {
			assert.ok(line.length <= SIDEBAR_RAIL_COLUMNS, `no side line exceeds the slot width: ${JSON.stringify(line)}`);
			assert.ok(line.startsWith("   "), "every side line keeps the 3-column gap before the rail");
		}
	} finally {
		uninstall();
		part.dispose?.();
	}
});
