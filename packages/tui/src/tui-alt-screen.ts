import { AltScreenScrollbar } from "./alt-screen-scrollbar.ts";
import { AltScreenSearch } from "./alt-screen-search-controller.ts";
import { AltScreenSelection } from "./alt-screen-selection.ts";
import { AltScreenFlashContainer } from "./components/alt-screen-flash.ts";
import { ScrollView } from "./components/scroll-view.ts";
import { getKeybindings } from "./keybindings.ts";
import { isKeyRelease, isKeyRepeat, matchesKey } from "./keys.ts";
import {
	getLayoutBoxesAt,
	getScrollbarGeometry,
	getScrollViewBox,
	getScrollViewsAt,
	type LayoutFrame,
	renderLayoutFrame,
} from "./layout.ts";
import { getLayoutNode } from "./layout-node.ts";
import { BoundedTerminalWriter } from "./output-writer.ts";
import type { Terminal } from "./terminal.ts";
import {
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	getCapabilities,
	getKittyImagePlacement,
	getKittyImagePlacementRows,
	type ImageProtocol,
	isImageLine,
	setCapabilities,
	type TerminalCapabilities,
} from "./terminal-image.ts";
import {
	type Component,
	Container,
	CURSOR_MARKER,
	compositeTuiLine,
	dispatchMouseEvent,
	retargetMouseEvent,
	rowAt,
	rowsHeight,
	TuiBase,
	type TuiMouseButton,
	type TuiMouseDispatchResult,
	type TuiMouseDispatchTarget,
	type TuiMouseEvent,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
import { sliceByColumn, truncateToWidth, visibleWidth } from "./utils.ts";
import { WheelScrollAccelerator, type WheelScrollLines } from "./wheel-scroll.ts";

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const DISABLE_AUTOWRAP = "\x1b[?7l";
const ENABLE_AUTOWRAP = "\x1b[?7h";
const ENABLE_BUTTON_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1004h\x1b[?1006h";
const ENABLE_ALL_MOTION_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h";
const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l";
/**
 * Terminals turn the wheel into cursor keys in the alternate screen (alternate scroll), which makes it
 * edit the input and walk its history instead of scrolling the transcript. Turn that off while the
 * mouse is not captured, where the app cannot see wheel events itself.
 */
const DISABLE_ALTERNATE_SCROLL = "\x1b[?1007l";
const ENABLE_ALTERNATE_SCROLL = "\x1b[?1007h";
/**
 * How long a press waits for the release that decides whether it was a wheel notch. A terminal that turns
 * the wheel into arrow keys writes press and release together, so the release arrives within a frame or
 * two, while a tapped arrow key is held for at least a display frame. See handleAlternateScrollKey().
 */
const ALTERNATE_SCROLL_HOLD_MS = 50;
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const BEGIN_SYNCHRONIZED_OUTPUT = "\x1b[?2026h";
const END_SYNCHRONIZED_OUTPUT = "\x1b[?2026l";
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const OSC133_PROMPT_START = /^\x1b\]133;A(?:\x07|\x1b\\)/;
const PAGE_SCROLL_OVERLAP = 4;
const ALT_WHEEL_SCROLL_MULTIPLIER = 5;
const MAX_CACHED_OFFSCREEN_KITTY_IMAGES = 16;
const MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES = 32 * 1024 * 1024;
const MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES = 64 * 1024 * 1024;
const DOUBLE_CLICK_INTERVAL_MS = 500;

interface CachedKittyImage {
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
}

interface SgrMouseEvent {
	button: number;
	x: number;
	y: number;
	release: boolean;
}

interface WheelEvent {
	direction: -1 | 1;
	x: number;
	y: number;
	button: number;
}

interface ScrollToEndIndicatorRect {
	row: number;
	column: number;
	width: number;
}

/** A vertical shift of one scroll view's content that a single scroll command can apply. */
interface RegionScroll {
	/** First and last screen row of the scrolled region. */
	top: number;
	bottom: number;
	/** Logical rows moved: positive scrolls the content up, exposing rows at the bottom. */
	lines: number;
	/** What each screen row shows after the scroll, or `undefined` where the scroll exposes new rows. */
	rows: (string | undefined)[];
}

export interface TuiAltScreenOptions {
	/**
	 * Logical lines moved for each mouse-wheel event (default: 1). `"auto"` accelerates fast wheel
	 * spins on terminals that send one event per notch. Alt+wheel moves five times as far.
	 */
	wheelScrollLines?: WheelScrollLines;
	/** Capture mouse events for viewport scrolling and application-owned text selection. */
	mouse?: boolean;
	/** Style a non-current transcript search match. */
	searchMatchStyle?: (text: string) => string;
	/** Style the current transcript search match. */
	searchCurrentMatchStyle?: (text: string) => string;
	/** Style a transcript search navigation button. */
	searchNavigationButtonStyle?: (text: string, hovered: boolean) => string;
	/**
	 * Render a clickable jump-to-end label. It is centered on the last row of a follow-end
	 * primary scroll view while that view is scrolled away from its end.
	 */
	scrollToEndIndicator?: () => string;
	/** Open an OSC 8 hyperlink activated with a primary-button click. */
	openUrl?: (url: string) => void;
	/** Handle an unmodified secondary-button press for clipboard paste. Currently enabled on Windows only. */
	onRightClickPaste?: () => void;
	/** Automatically copy selected text to the clipboard on mouse release (default: true). */
	copyOnSelect?: boolean;
	/**
	 * Copy selected text to the system clipboard. Return `true` on success, an error message to
	 * display on failure, or `false` for a generic error. When omitted, the selection is copied
	 * via an OSC 52 write.
	 */
	copySelection?: (text: string) => Promise<boolean | string>;
}

// Terminals that forward the right-click to mouse-tracking apps and also paste
// the clipboard themselves. pi's synthetic paste would duplicate their paste.
const RIGHT_CLICK_PASTING_TERMINALS = new Set(["vscode", "tabby"]);

function terminalPastesOnRightClick(): boolean {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase();
	return termProgram !== undefined && RIGHT_CLICK_PASTING_TERMINALS.has(termProgram);
}

/** Alternate-screen TUI with a scrollable, application-owned viewport. */
export class TuiAltScreen extends TuiBase implements ViewportTUI {
	readonly mode = "fullscreen" as const;
	readonly [VIEWPORT_TUI] = true as const;
	private previousScreen: string[] = [];
	/** Scroll position of the primary scroll view when `previousScreen` was painted. */
	private previousScrollTop = 0;
	private previousPrimaryScrollView: ScrollView | undefined;
	private lastDocument: string[] = [];
	private previousScreenWidth = 0;
	private previousScreenHeight = 0;
	private layoutRoot: Component | undefined;
	private currentLayout: LayoutFrame | undefined;
	private readonly implicitDocument: Component;
	private readonly implicitScrollView: ScrollView;
	private readonly flashes: AltScreenFlashContainer;
	private altScreenActive = false;
	private imageProtocol: ImageProtocol = null;
	private savedCapabilities?: TerminalCapabilities;
	private readonly uploadedKittyImages = new Map<number, CachedKittyImage>();
	private scrollToEndIndicatorRect?: ScrollToEndIndicatorRect;
	private mouseCapture?: TuiMouseDispatchTarget;
	private mousePressTarget?: TuiMouseDispatchTarget;
	private mousePressPoint?: { x: number; y: number };
	private mousePressMoved = false;
	private lastComponentClick?: {
		timestamp: number;
		count: number;
		component: Component;
		x: number;
		y: number;
	};
	private readonly wheelScroll: WheelScrollAccelerator;
	private mouseEnabled: boolean;
	/** Arrow press waiting for the release that tells a wheel notch from a typed key. */
	private heldAlternateScrollPress?: { data: string; direction: -1 | 1 };
	private alternateScrollHoldTimer?: NodeJS.Timeout;
	private replayingAlternateScrollPress = false;
	private readonly scrollToEndIndicator?: () => string;
	private readonly onRightClickPaste?: () => void;
	private readonly scrollbar: AltScreenScrollbar;
	private readonly search: AltScreenSearch;
	private readonly selection: AltScreenSelection;

	constructor(
		terminal: Terminal,
		showHardwareCursor?: boolean,
		logDirectory?: string,
		options: TuiAltScreenOptions = {},
	) {
		super(terminal, showHardwareCursor, logDirectory);
		this.implicitDocument = {
			render: (width) => super.render(width),
			handleMouse: (event) => super.handleMouse(event),
			invalidate: () => {
				for (const child of this.children) child.invalidate();
			},
		};
		this.implicitScrollView = new ScrollView(this.implicitDocument, { follow: "end", primary: true });
		this.flashes = new AltScreenFlashContainer(() => this.requestRender());
		this.wheelScroll = new WheelScrollAccelerator(options.wheelScrollLines ?? 1);
		this.mouseEnabled = options.mouse ?? true;
		this.scrollToEndIndicator = options.scrollToEndIndicator;
		this.onRightClickPaste = options.onRightClickPaste;
		this.selection = new AltScreenSelection(
			{
				getRows: () => this.terminal.rows,
				getColumns: () => this.terminal.columns,
				getLayout: () => this.currentLayout,
				getScreen: () => this.previousScreen,
				write: (data) => this.terminal.write(data),
				requestRender: () => this.requestRender(),
				hasOverlay: () => this.hasOverlay(),
				flash: (message, durationMs) => this.flash(message, durationMs),
				tryDispatchClick: (button, x, y, clickCount) => this.tryDispatchComponentClick(button, x, y, clickCount),
				...(options.openUrl ? { openUrl: options.openUrl } : {}),
				...(options.copySelection ? { copySelection: options.copySelection } : {}),
			},
			options.copyOnSelect ?? true,
		);
		this.scrollbar = new AltScreenScrollbar({
			getLayout: () => this.currentLayout,
			hasOverlay: () => this.hasOverlay(),
			clearSelection: () => this.selection.reset(),
		});
		this.search = new AltScreenSearch(
			{
				getPrimaryScrollView: () => this.getPrimaryScrollView(),
				getImplicitScrollView: () => this.implicitScrollView,
				getColumns: () => this.terminal.columns,
				requestRender: () => this.requestRender(),
				showOverlay: (component, overlayOptions) => this.showOverlay(component, overlayOptions),
			},
			{
				matchStyle: options.searchMatchStyle ?? ((text) => `\x1b[4m${text}\x1b[24m`),
				currentMatchStyle: options.searchCurrentMatchStyle ?? ((text) => `\x1b[1;7m${text}\x1b[22;27m`),
				navigationButtonStyle: options.searchNavigationButtonStyle ?? ((text) => text),
			},
		);
		this.addInputListener((data) => this.handleViewportInput(data));
	}

	get viewportTop(): number {
		return this.getPrimaryScrollView().scrollTop;
	}

	get isFollowingOutput(): boolean {
		return this.getPrimaryScrollView().isFollowingEnd;
	}

	setWheelScrollLines(lines: WheelScrollLines): void {
		this.wheelScroll.setLines(lines);
	}

	getCopyOnSelect(): boolean {
		return this.selection.getCopyOnSelect();
	}

	setCopyOnSelect(enabled: boolean): void {
		this.selection.setCopyOnSelect(enabled);
	}

	/** Whether the fullscreen viewport has a non-empty active text selection. */
	hasActiveSelection(): boolean {
		return this.selection.hasActiveSelection();
	}

	/** Copy the active fullscreen text selection, if any, using the configured selection clipboard path. */
	async copyActiveSelectionToClipboard(): Promise<boolean> {
		return this.selection.copyActiveSelectionToClipboard();
	}

	/** Drop the text selection and multi-click history, e.g. before the host replaces the transcript. */
	resetTextSelection(): void {
		this.selection.reset();
	}

	/** The lines of the last rendered frame, one per terminal row, as written to the terminal. */
	getScreenLines(): string[] {
		return [...this.previousScreen];
	}

	setLayoutRoot(component: Component | undefined): void {
		if (this.layoutRoot === component) return;
		this.layoutRoot = component;
		this.currentLayout = undefined;
		this.requestRender();
	}

	override render(width: number): readonly string[] {
		return this.layoutRoot?.render(width) ?? super.render(width);
	}

	protected override getMountedRoots(): readonly Component[] {
		return this.layoutRoot ? [this.layoutRoot] : this.children;
	}

	private getPrimaryScrollView(): ScrollView {
		return this.currentLayout?.primaryScrollView ?? this.implicitScrollView;
	}

	protected override beforeTerminalStart(): void {
		this.selection.cancelPress();
		this.scrollbar.reset();
		this.flashes.dispose();
		this.altScreenActive = true;
		const capabilities = getCapabilities();
		this.imageProtocol = capabilities.images;
		this.uploadedKittyImages.clear();
		if (capabilities.images === "iterm2") {
			this.savedCapabilities = capabilities;
			setCapabilities({ ...capabilities, images: null });
			this.invalidate();
		}
		this.lastDocument = [];
		this.selection.reset();
		this.clearComponentMouseGesture();
		this.lastComponentClick = undefined;
		this.resetRenderState();
		this.terminal.write(
			`${ENTER_ALT_SCREEN}${DISABLE_AUTOWRAP}${this.mouseEnabled ? this.mouseEnableSequence() : DISABLE_ALTERNATE_SCROLL}\x1b[2J\x1b[H\x1b[?25l`,
		);
	}

	/**
	 * Turn terminal mouse reporting on or off while the alternate screen is active. With it off, the
	 * terminal keeps click-drag selection and copy, at the cost of wheel events: the alternate screen
	 * has no scrollback of its own, so wheel scrolling, hover and scrollbar dragging stop working.
	 */
	setMouseEnabled(enabled: boolean): void {
		if (this.mouseEnabled === enabled) return;
		this.mouseEnabled = enabled;
		this.releaseAlternateScrollPress();
		this.selection.reset();
		this.scrollbar.reset();
		this.clearComponentMouseGesture();
		this.lastComponentClick = undefined;
		if (!this.altScreenActive) return;
		this.terminal.write(
			enabled
				? `${this.mouseEnableSequence()}${ENABLE_ALTERNATE_SCROLL}`
				: `${DISABLE_MOUSE}${DISABLE_ALTERNATE_SCROLL}`,
		);
		this.requestRender();
	}

	// Multiplexers can lag when every pointer movement is forwarded. Button-motion tracking
	// preserves clicks, wheel events, selections, and scrollbar dragging.
	private mouseEnableSequence(): string {
		const term = process.env.TERM?.toLowerCase() ?? "";
		return process.env.TMUX !== undefined ||
			process.env.ZELLIJ !== undefined ||
			process.env.STY !== undefined ||
			term.startsWith("tmux") ||
			term.startsWith("screen")
			? ENABLE_BUTTON_MOTION_MOUSE
			: ENABLE_ALL_MOTION_MOUSE;
	}

	protected override beforeTerminalStop(_options: TuiStopOptions): void {
		this.releaseAlternateScrollPress();
		this.search.close();
		this.selection.cancelPress();
		this.scrollbar.reset();
		this.clearComponentMouseGesture();
		this.flashes.dispose();
		if (!this.altScreenActive) return;
		this.terminal.write(
			`${BEGIN_SYNCHRONIZED_OUTPUT}${this.deleteKittyImages()}${this.mouseEnabled ? DISABLE_MOUSE : ENABLE_ALTERNATE_SCROLL}${ENABLE_AUTOWRAP}${END_SYNCHRONIZED_OUTPUT}`,
		);
		this.uploadedKittyImages.clear();
	}

	protected override afterTerminalStop(options: TuiStopOptions): void {
		if (!this.altScreenActive) return;
		this.altScreenActive = false;
		if (options.preserveScreen) {
			this.terminal.write(`${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`);
		} else {
			const width = Math.max(1, this.terminal.columns);
			const documentLines = this.resolveFakeCursors(this.render(width)).map((line) =>
				line.replace(OSC133_ZONE_PREFIX, ""),
			);
			this.lastDocument = this.applyLineResets(documentLines.map((line) => line.replaceAll(CURSOR_MARKER, ""))).map(
				(line) => (isImageLine(line) || visibleWidth(line) <= width ? line : sliceByColumn(line, 0, width, true)),
			);
			let buffer = `${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}${DISABLE_AUTOWRAP}`;
			for (let row = 0; row < this.lastDocument.length; row++) {
				if (row > 0) buffer += "\r\n";
				buffer += `\r\x1b[2K${this.lastDocument[row] ?? ""}`;
			}
			buffer += `\x1b[0m${ENABLE_AUTOWRAP}\r\n\x1b[?25h${END_SYNCHRONIZED_OUTPUT}`;
			this.terminal.write(buffer);
		}
		if (this.savedCapabilities) {
			setCapabilities(this.savedCapabilities);
			this.savedCapabilities = undefined;
		}
	}

	protected override getExitRestorePrefix(): string {
		const prefix = super.getExitRestorePrefix();
		if (!this.altScreenActive) return prefix;
		return `${END_SYNCHRONIZED_OUTPUT}${this.mouseEnabled ? DISABLE_MOUSE : ""}${ENABLE_AUTOWRAP}${prefix}`;
	}

	protected override getExitRestoreSuffix(): string {
		// Kitty keyboard flags are per screen, so the terminal pops them before the alternate screen is left.
		return `${super.getExitRestoreSuffix()}${this.altScreenActive ? `${EXIT_ALT_SCREEN}\x1b[?25h` : ""}`;
	}

	private deleteKittyImages(): string {
		return this.imageProtocol === "kitty" ? deleteAllKittyImages() : "";
	}

	private prepareKittyScreen(screen: string[]): { lines: string[]; evictedImageDeletion: string } {
		const visibleImageIds = new Set<number>();
		const lines = screen.map((line) => {
			const placement = getKittyImagePlacement(line);
			if (!placement) return line;
			visibleImageIds.add(placement.imageId);

			const cachedImage = this.uploadedKittyImages.get(placement.imageId);
			const nextCachedImage = {
				transmissionGeneration: placement.transmissionGeneration,
				transmissionBytes: placement.transmissionBytes,
				estimatedDecodedBytes: placement.estimatedDecodedBytes,
			};
			if (cachedImage) this.uploadedKittyImages.delete(placement.imageId);
			this.uploadedKittyImages.set(placement.imageId, nextCachedImage);

			return cachedImage?.transmissionGeneration === placement.transmissionGeneration
				? placement.replacementLine
				: line;
		});

		let cachedOffscreenImageCount = 0;
		let cachedOffscreenTransmissionBytes = 0;
		let cachedOffscreenDecodedBytes = 0;
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (visibleImageIds.has(imageId)) continue;
			cachedOffscreenImageCount += 1;
			cachedOffscreenTransmissionBytes += cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes += cachedImage.estimatedDecodedBytes;
		}

		let evictedImageDeletion = "";
		for (const [imageId, cachedImage] of this.uploadedKittyImages) {
			if (
				cachedOffscreenImageCount <= MAX_CACHED_OFFSCREEN_KITTY_IMAGES &&
				cachedOffscreenTransmissionBytes <= MAX_CACHED_OFFSCREEN_KITTY_TRANSMISSION_BYTES &&
				cachedOffscreenDecodedBytes <= MAX_CACHED_OFFSCREEN_KITTY_DECODED_BYTES
			) {
				break;
			}
			if (visibleImageIds.has(imageId)) continue;
			evictedImageDeletion += deleteKittyImage(imageId);
			this.uploadedKittyImages.delete(imageId);
			cachedOffscreenImageCount -= 1;
			cachedOffscreenTransmissionBytes -= cachedImage.transmissionBytes;
			cachedOffscreenDecodedBytes -= cachedImage.estimatedDecodedBytes;
		}
		return { lines, evictedImageDeletion };
	}

	protected override resetRenderState(): void {
		this.previousScreen = [];
		this.previousScrollTop = 0;
		this.previousPrimaryScrollView = undefined;
		this.previousScreenWidth = 0;
		this.previousScreenHeight = 0;
		this.currentLayout = undefined;
	}

	scrollBy(lines: number): void {
		this.getPrimaryScrollView().scrollBy(lines);
		this.requestViewRender();
	}

	scrollToTop(): void {
		this.getPrimaryScrollView().scrollToStart();
		this.requestViewRender();
	}

	scrollToBottom(): void {
		this.getPrimaryScrollView().scrollToEnd();
		this.requestViewRender();
	}

	private scrollToPrompt(direction: -1 | 1): void {
		if (!this.currentLayout) return;
		const scrollView = this.getPrimaryScrollView();
		const content = getScrollViewBox(this.currentLayout, scrollView)?.scrollContent;
		if (!content) return;

		for (let row = scrollView.scrollTop + direction; row >= 0 && row < rowsHeight(content); row += direction) {
			if (!OSC133_PROMPT_START.test(rowAt(content, row) ?? "")) continue;
			scrollView.scrollTo(row);
			this.requestViewRender();
			return;
		}
	}

	/** Show a transient message in the alternate-screen flash stack. */
	flash(message: string, durationMs?: number): void {
		this.flashes.flash(message, durationMs);
	}

	/** Focused overlays and components that capture viewport input receive viewport keys instead of the transcript. */
	private shouldDeferViewportInputToOverlay(): boolean {
		if (this.getFocusedComponent()?.capturesViewportInput) return true;
		return this.isOverlayFocused() && !this.search.isFocused();
	}

	private clearComponentMouseGesture(): void {
		this.mouseCapture = undefined;
		this.mousePressTarget = undefined;
		this.mousePressPoint = undefined;
		this.mousePressMoved = false;
	}

	/**
	 * Terminals that do not honour DECSET 1007 (kitty) turn the wheel in the alternate screen into an
	 * ArrowUp/ArrowDown press followed by its release while the mouse is not captured, which moves the
	 * prompt cursor instead of scrolling the transcript. A wheel's release always comes, so hold the press
	 * and let what arrives first decide: the release means a wheel notch, anything else means a key.
	 */
	private handleAlternateScrollKey(data: string): { consume?: boolean } | undefined {
		if (this.replayingAlternateScrollPress) return undefined;
		const held = this.heldAlternateScrollPress;
		if (held) {
			this.heldAlternateScrollPress = undefined;
			this.clearAlternateScrollHold();
			if (isKeyRelease(data) && this.alternateScrollDirection(data) === held.direction) {
				this.scrollBy(held.direction);
				return { consume: true };
			}
			this.replayAlternateScrollPress(held.data);
		}
		if (!this.holdsAlternateScrollPress() || isKeyRelease(data) || isKeyRepeat(data)) return undefined;
		const direction = this.alternateScrollDirection(data);
		if (direction === undefined) return undefined;
		this.heldAlternateScrollPress = { data, direction };
		this.alternateScrollHoldTimer = setTimeout(() => this.releaseAlternateScrollPress(), ALTERNATE_SCROLL_HOLD_MS);
		this.alternateScrollHoldTimer.unref();
		return { consume: true };
	}

	/** Only a terminal that reports key releases, ignores alternate-scroll control, and has no overlay holds. */
	private holdsAlternateScrollPress(): boolean {
		return (
			!this.mouseEnabled &&
			this.terminal.kittyProtocolActive &&
			!this.shouldDeferViewportInputToOverlay() &&
			!this.search.isFocused()
		);
	}

	/** Give the held press back as the key it was, because nothing said it came from the wheel. */
	private releaseAlternateScrollPress(): void {
		this.clearAlternateScrollHold();
		const held = this.heldAlternateScrollPress;
		this.heldAlternateScrollPress = undefined;
		if (held) this.replayAlternateScrollPress(held.data);
	}

	private clearAlternateScrollHold(): void {
		if (!this.alternateScrollHoldTimer) return;
		clearTimeout(this.alternateScrollHoldTimer);
		this.alternateScrollHoldTimer = undefined;
	}

	private alternateScrollDirection(data: string): -1 | 1 | undefined {
		if (matchesKey(data, "up")) return -1;
		if (matchesKey(data, "down")) return 1;
		return undefined;
	}

	private replayAlternateScrollPress(data: string): void {
		this.replayingAlternateScrollPress = true;
		try {
			this.dispatchTerminalInput(data);
		} finally {
			this.replayingAlternateScrollPress = false;
		}
	}

	private handleViewportInput(data: string): { consume?: boolean } | undefined {
		if (data === FOCUS_OUT) {
			const hadNonEmptyActiveSelection = this.selection.handleFocusOut();
			this.scrollbar.stopHover();
			this.search.clearHover();
			this.scrollbar.stopDrag();
			this.clearComponentMouseGesture();
			this.lastComponentClick = undefined;
			if (hadNonEmptyActiveSelection) this.requestRender();
			return { consume: true };
		}
		if (data === FOCUS_IN) return { consume: true };

		const alternateScroll = this.handleAlternateScrollKey(data);
		if (alternateScroll) return alternateScroll;

		const wheelEvent = this.parseWheelEvent(data);
		if (wheelEvent) {
			const lines = this.wheelScroll.next(wheelEvent.direction, performance.now());
			// SGR mouse button codes use bit 3 (value 8) for the Alt modifier.
			const wheelDelta =
				wheelEvent.direction * ((wheelEvent.button & 8) !== 0 ? lines * ALT_WHEEL_SCROLL_MULTIPLIER : lines);
			// The wheel scrolls content: it goes to an open overlay (dialogs scroll their own lists) and
			// otherwise to the scroll views, never to components that would treat it as input.
			const event = this.createMouseEvent("wheel", wheelEvent.button, wheelEvent.x, wheelEvent.y, { wheelDelta });
			const overlay = this.dispatchMouseToOverlay(event);
			if (overlay.result) {
				if (this.applyMouseDispatchResult(event, overlay.result)) this.requestRender();
				return { consume: true };
			}
			this.routeWheel(wheelEvent, wheelDelta);
			return { consume: true };
		}
		const mouseEvent = this.parseSgrMouseEvent(data);
		if (mouseEvent) {
			this.handleMouseEvent(mouseEvent);
			return { consume: true };
		}
		if (this.isMouseSequence(data)) return { consume: true };

		const keybindings = getKeybindings();
		const isRelease = isKeyRelease(data);
		if (this.search.handleInput(data)) return { consume: true };
		if (this.shouldDeferViewportInputToOverlay()) return undefined;
		if (keybindings.matches(data, "tui.altScreen.pageUp")) {
			if (!isRelease) {
				this.scrollBy(-Math.max(1, this.getPrimaryScrollView().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.pageDown")) {
			if (!isRelease) {
				this.scrollBy(Math.max(1, this.getPrimaryScrollView().viewportHeight - PAGE_SCROLL_OVERLAP));
			}
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageUp")) {
			if (!isRelease) this.scrollBy(-Math.max(1, Math.floor(this.getPrimaryScrollView().viewportHeight / 2)));
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.halfPageDown")) {
			if (!isRelease) this.scrollBy(Math.max(1, Math.floor(this.getPrimaryScrollView().viewportHeight / 2)));
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.lineUp")) {
			if (!isRelease) this.scrollBy(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.lineDown")) {
			if (!isRelease) this.scrollBy(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.previousPrompt")) {
			if (!isRelease) this.scrollToPrompt(-1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.nextPrompt")) {
			if (!isRelease) this.scrollToPrompt(1);
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.top")) {
			if (!isRelease) this.scrollToTop();
			return { consume: true };
		}
		if (keybindings.matches(data, "tui.altScreen.bottom")) {
			if (!isRelease) this.scrollToBottom();
			return { consume: true };
		}
		return undefined;
	}

	private decodeMouseButton(button: number): TuiMouseButton {
		switch (button & 3) {
			case 0:
				return "left";
			case 1:
				return "middle";
			case 2:
				return "right";
			default:
				return "none";
		}
	}

	private createMouseEvent(
		type: TuiMouseEvent["type"],
		button: number,
		x: number,
		y: number,
		extra: Partial<Pick<TuiMouseEvent, "wheelDelta" | "clickCount">> = {},
	): TuiMouseEvent {
		return {
			type,
			button: type === "wheel" ? "none" : this.decodeMouseButton(button),
			x,
			y,
			screenX: x,
			screenY: y,
			width: Math.max(1, this.terminal.columns),
			height: Math.max(1, this.terminal.rows),
			shift: (button & 4) !== 0,
			alt: (button & 8) !== 0,
			ctrl: (button & 16) !== 0,
			...(extra.wheelDelta === undefined ? {} : { wheelDelta: extra.wheelDelta }),
			...(extra.clickCount === undefined ? {} : { clickCount: extra.clickCount }),
		};
	}

	private dispatchMouseToLayout(event: TuiMouseEvent): TuiMouseDispatchResult | undefined {
		if (!this.currentLayout) return undefined;
		const visited = new Set<Component>();
		const boxes = getLayoutBoxesAt(this.currentLayout, event.screenX, event.screenY);
		for (const box of boxes) {
			if (visited.has(box.component)) continue;
			if (getLayoutNode(box.component) && box.component.handleMouse === Container.prototype.handleMouse) continue;
			visited.add(box.component);
			const result = dispatchMouseEvent(box.component, {
				...event,
				x: event.screenX - box.rect.x,
				y: event.screenY - box.rect.y,
				width: box.rect.width,
				height: box.rect.height,
			});
			if (result) return result;
		}
		return undefined;
	}

	private applyMouseDispatchResult(event: TuiMouseEvent, result: TuiMouseDispatchResult): boolean {
		const focusTarget = this.resolveMouseFocusTarget(result.focusTarget ?? result.target.component);
		const focusChanged = result.focus === true && this.getFocusedComponent() !== focusTarget;
		if (result.focus) this.setFocus(focusTarget);
		if (result.capture) this.mouseCapture = result.target;
		return (
			result.render ??
			(focusChanged ||
				event.type === "press" ||
				event.type === "click" ||
				event.type === "drag" ||
				event.type === "wheel")
		);
	}

	/** Dispatch a completed selection click to overlays/components; used by the selection controller. */
	private tryDispatchComponentClick(
		button: number,
		x: number,
		y: number,
		clickCount: number,
	): { render: boolean } | undefined {
		const event = this.createMouseEvent("click", button, x, y, { clickCount });
		const overlay = this.dispatchMouseToOverlay(event);
		const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(event));
		if (!result) return undefined;
		return { render: this.applyMouseDispatchResult(event, result) };
	}

	private dispatchMouseToTarget(
		event: TuiMouseEvent,
		target: TuiMouseDispatchTarget,
	): TuiMouseDispatchResult | undefined {
		return dispatchMouseEvent(target.component, retargetMouseEvent(event, target));
	}

	private getComponentClickCount(target: TuiMouseDispatchTarget, x: number, y: number): number {
		const now = Date.now();
		const previous = this.lastComponentClick;
		const count =
			previous &&
			now - previous.timestamp <= DOUBLE_CLICK_INTERVAL_MS &&
			previous.component === target.component &&
			previous.x === x &&
			previous.y === y
				? (previous.count % 3) + 1
				: 1;
		this.lastComponentClick = { timestamp: now, count, component: target.component, x, y };
		return count;
	}

	private handleMouseEvent(raw: SgrMouseEvent): void {
		const isMotion = (raw.button & 32) !== 0;
		const type: TuiMouseEvent["type"] = raw.release
			? "release"
			: isMotion
				? this.decodeMouseButton(raw.button) === "none"
					? "move"
					: "drag"
				: "press";
		const event = this.createMouseEvent(type, raw.button, raw.x, raw.y);

		if (this.mouseCapture || this.mousePressTarget) {
			const target = this.mouseCapture ?? this.mousePressTarget!;
			if (this.mousePressPoint && (raw.x !== this.mousePressPoint.x || raw.y !== this.mousePressPoint.y)) {
				this.mousePressMoved = true;
				this.lastComponentClick = undefined;
			}
			let render = false;
			const targetResult = this.dispatchMouseToTarget(event, target);
			if (targetResult) render = this.applyMouseDispatchResult(event, targetResult);
			if (raw.release) {
				if (!this.mousePressMoved && this.mousePressPoint?.x === raw.x && this.mousePressPoint.y === raw.y) {
					const clickEvent = this.createMouseEvent("click", raw.button, raw.x, raw.y, {
						clickCount: this.getComponentClickCount(target, raw.x, raw.y),
					});
					const clickResult = this.dispatchMouseToTarget(clickEvent, target);
					if (clickResult) render = this.applyMouseDispatchResult(clickEvent, clickResult) || render;
				}
				this.clearComponentMouseGesture();
			}
			if (render) this.requestRender();
			return;
		}

		if (this.search.handleMouseEvent(raw)) return;

		const overlay = this.dispatchMouseToOverlay(event);
		if (!overlay.hit) {
			if (this.handleScrollToEndIndicatorMouseEvent(raw)) return;
			const scrollbarHandled = this.scrollbar.handleMouseEvent(raw);
			if (!this.scrollbar.isDragging()) this.scrollbar.updateHover(raw.x, raw.y);
			if (scrollbarHandled) return;
		} else {
			this.scrollbar.stopHover();
		}

		const result = overlay.result ?? (overlay.hit ? undefined : this.dispatchMouseToLayout(event));
		if (result) {
			const render = this.applyMouseDispatchResult(event, result);
			if (type === "press") {
				this.selection.clear();
				this.mousePressTarget = result.target;
				this.mousePressPoint = { x: raw.x, y: raw.y };
				this.mousePressMoved = false;
			}
			if (render) this.requestRender();
			return;
		}

		if (this.handleRightClickPaste(raw)) return;
		this.selection.handleMouseEvent(raw);
	}

	private parseWheelEvent(data: string): WheelEvent | undefined {
		const sgr = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]$/.exec(data);
		if (sgr) {
			const button = Number.parseInt(sgr[1], 10);
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: Number.parseInt(sgr[2], 10) - 1,
				y: Number.parseInt(sgr[3], 10) - 1,
				button,
			};
		}
		if (data.length === 6 && data.startsWith("\x1b[M")) {
			const button = data.charCodeAt(3) - 32;
			if ((button & 64) === 0) return undefined;
			const direction = button & 3;
			if (direction !== 0 && direction !== 1) return undefined;
			return {
				direction: direction === 0 ? -1 : 1,
				x: data.charCodeAt(4) - 33,
				y: data.charCodeAt(5) - 33,
				button,
			};
		}
		return undefined;
	}

	private routeWheel(event: WheelEvent, delta: number): void {
		let remaining = delta;
		const seen = new Set<ScrollView>();
		for (const scrollView of this.currentLayout ? getScrollViewsAt(this.currentLayout, event.x, event.y) : []) {
			seen.add(scrollView);
			remaining = scrollView.scrollBy(remaining);
			if (remaining === 0 || scrollView.overscroll === "contain") break;
		}
		const primary = this.getPrimaryScrollView();
		if (remaining !== 0 && !seen.has(primary)) primary.scrollBy(remaining);
		this.scrollbar.updateHover(event.x, event.y);
		// Scrolling moves the viewport only. Reusing the previous component output keeps a wheel
		// frame O(viewport); re-rendering a long transcript on every wheel event saturated a core.
		this.requestViewRender();
	}

	private parseSgrMouseEvent(data: string): SgrMouseEvent | undefined {
		const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
		if (!match) return undefined;
		return {
			button: Number.parseInt(match[1], 10),
			x: Number.parseInt(match[2], 10) - 1,
			y: Number.parseInt(match[3], 10) - 1,
			release: match[4] === "m",
		};
	}

	private handleRightClickPaste(event: SgrMouseEvent): boolean {
		if (
			!this.onRightClickPaste ||
			process.platform !== "win32" ||
			terminalPastesOnRightClick() ||
			event.release ||
			event.button !== 2
		) {
			return false;
		}
		try {
			this.onRightClickPaste();
		} catch {
			// Clipboard paste is best-effort.
		}
		return true;
	}

	private handleScrollToEndIndicatorMouseEvent(event: SgrMouseEvent): boolean {
		const rect = this.scrollToEndIndicatorRect;
		if (!rect || event.release || (event.button & 32) !== 0 || (event.button & 3) !== 0) return false;
		if (event.y !== rect.row || event.x < rect.column || event.x >= rect.column + rect.width) return false;
		this.scrollToBottom();
		return true;
	}

	private isMouseSequence(data: string): boolean {
		return /^\x1b\[<\d+;\d+;\d+[Mm]$/.test(data) || (data.length === 6 && data.startsWith("\x1b[M"));
	}

	private compositeScrollToEndIndicator(screen: string[], layout: LayoutFrame, width: number): string[] {
		this.scrollToEndIndicatorRect = undefined;
		const scrollView = layout.primaryScrollView ?? this.implicitScrollView;
		if (!this.scrollToEndIndicator || !scrollView.followEnd || scrollView.isFollowingEnd) return screen;
		const box = getScrollViewBox(layout, scrollView);
		const clip = box?.clip;
		if (!clip || clip.width <= 0 || clip.height <= 0) return screen;
		const row = clip.y + clip.height - 1;
		if (row >= screen.length || isImageLine(screen[row] ?? "")) return screen;
		const scrollbarColumn = box ? getScrollbarGeometry(box)?.column : undefined;
		const label = truncateToWidth(this.scrollToEndIndicator(), clip.width, "");
		const labelWidth = visibleWidth(label);
		const column = clip.x + Math.floor((clip.width - labelWidth) / 2);
		const rightEdge = scrollbarColumn ?? clip.x + clip.width;
		const availableWidth = Math.max(0, rightEdge - column);
		const text = truncateToWidth(label, availableWidth, "");
		const textWidth = visibleWidth(text);
		if (textWidth === 0) return screen;
		const result = [...screen];
		result[row] = compositeTuiLine(result[row] ?? "", text, column, textWidth, width);
		this.scrollToEndIndicatorRect = { row, column, width: textWidth };
		return result;
	}

	/**
	 * Plan a region scroll for a frame that moved the primary scroll view's content. The plan shifts the
	 * previous screen by the scrolled rows, so the row diff writes only the rows the scroll exposes and
	 * the rows that differ from the moved content.
	 *
	 * Skipped for images, which do not scroll with the text on every terminal, and when the shifted rows
	 * do not mostly match: content that grew above the viewport moves the scroll position without moving
	 * a row, so the scroll command would only be paid for and undone by row writes.
	 */
	private planRegionScroll(layout: LayoutFrame, screen: string[], height: number): RegionScroll | undefined {
		const scrollView = layout.primaryScrollView;
		if (!scrollView || scrollView !== this.previousPrimaryScrollView) return undefined;
		const lines = scrollView.scrollTop - this.previousScrollTop;
		if (lines === 0) return undefined;
		const box = getScrollViewBox(layout, scrollView);
		if (!box) return undefined;
		const top = Math.max(0, box.clip.y);
		const bottom = Math.min(height, box.clip.y + box.clip.height) - 1;
		if (bottom - top + 1 <= Math.abs(lines)) return undefined;
		if (screen.some(isImageLine) || this.previousScreen.some(isImageLine)) return undefined;

		const rows: (string | undefined)[] = new Array(height);
		let matched = 0;
		for (let row = 0; row < height; row++) {
			// The region scroll moves rows inside the region only; outside it every row keeps its place.
			const source = row < top || row > bottom ? row : row + lines;
			rows[row] = source < top || source > bottom ? undefined : this.previousScreen[source];
			if (rows[row] !== undefined && screen[row] === rows[row]) matched += 1;
		}
		if (matched * 2 <= bottom - top + 1) return undefined;
		return { top, bottom, lines, rows };
	}

	private compositeFlashes(screen: string[], width: number, height: number): string[] {
		const flashLines = this.flashes.render(width).slice(-height);
		if (flashLines.length === 0) return screen;
		const result = [...screen];
		while (result.length < height) result.push("");
		for (let row = 0; row < flashLines.length; row++) {
			const line = flashLines[row]!;
			const flashWidth = visibleWidth(line);
			if (flashWidth === 0) continue;
			result[row] = compositeTuiLine(result[row] ?? "", line, width - flashWidth, flashWidth, width);
		}
		return result;
	}

	protected override doRender(): void {
		if (this.stopped || !this.altScreenActive) return;
		const width = Math.max(1, this.terminal.columns);
		const height = Math.max(1, this.terminal.rows);
		const root = this.layoutRoot ?? this.implicitScrollView;
		const requestViewRender = () => this.requestViewRender();
		// A frame whose components did not change (scrolling, selection, hover) reuses the previous
		// output, so it costs O(viewport) instead of re-rendering the whole transcript.
		const reusableOutput = this.contentChanged ? undefined : this.currentLayout?.renderCache;
		this.contentChanged = false;
		let nextLayout = renderLayoutFrame(root, width, height, requestViewRender, reusableOutput);
		if (this.search.refresh(nextLayout)) {
			nextLayout = renderLayoutFrame(root, width, height, requestViewRender, nextLayout.renderCache);
		}
		// Resolve fake cursors before highlighting and compositing, which only track SGR codes
		let screen = this.resolveFakeCursors(nextLayout.lines.map((line) => line.replace(OSC133_ZONE_PREFIX, "")));
		screen = this.search.applyHighlights(screen, nextLayout);
		screen = this.compositeScrollToEndIndicator(screen, nextLayout, width);
		screen = this.compositeOverlays(screen, width, height);
		if (screen.length > height) screen = screen.slice(screen.length - height);
		screen = this.selection.apply(screen, nextLayout);
		screen = this.compositeFlashes(screen, width, height);

		const cursorPos = this.extractCursorPosition(screen, height);
		screen = this.applyLineResets(screen).map((line) => {
			if (isImageLine(line) || visibleWidth(line) <= width) return line;
			return sliceByColumn(line, 0, width, true);
		});

		const fullRedraw =
			this.previousScreen.length === 0 || this.previousScreenWidth !== width || this.previousScreenHeight !== height;
		const regionScroll = fullRedraw ? undefined : this.planRegionScroll(nextLayout, screen, height);
		const previousRows = regionScroll?.rows ?? this.previousScreen;
		const changedRows = screen.map((line, row) => line !== previousRows[row]);
		const imageAnchorsNeedRedraw = screen.some(
			(line, row) => changedRows[row] && (isImageLine(line) || isImageLine(this.previousScreen[row] ?? "")),
		);
		const imageCellsNeedRedraw =
			!imageAnchorsNeedRedraw &&
			this.imageProtocol === "kitty" &&
			changedRows.some(Boolean) &&
			screen.some((line, row) => {
				const placementRows = getKittyImagePlacementRows(line);
				if (placementRows === undefined) return false;
				for (let coveredRow = row; coveredRow < row + placementRows; coveredRow++) {
					if (changedRows[coveredRow]) return true;
				}
				return false;
			});
		const imagesNeedRedraw = imageAnchorsNeedRedraw || imageCellsNeedRedraw;
		const redrawImages = fullRedraw || imagesNeedRedraw;
		const hadUploadedKittyImages = this.uploadedKittyImages.size > 0;
		const preparedKittyScreen =
			redrawImages && this.imageProtocol === "kitty"
				? this.prepareKittyScreen(screen)
				: { lines: screen, evictedImageDeletion: "" };

		const output = new BoundedTerminalWriter((data) => this.terminal.write(data));
		output.append(BEGIN_SYNCHRONIZED_OUTPUT);
		if (fullRedraw) {
			this.fullRedrawCount += 1;
			if (this.imageProtocol === "kitty" && hadUploadedKittyImages) {
				// Kitty frees image data without placements on ED 2, which would break placement-only reuse.
				// Every row is cleared with EL 2 below, so keep the uploads and skip the screen clear.
				output.append(deleteAllKittyPlacements());
			} else {
				output.append(`${this.deleteKittyImages()}\x1b[2J`);
			}
		} else if (imagesNeedRedraw) {
			if (this.imageProtocol === "iterm2") output.append("\x1b[2J");
			else if (this.imageProtocol === "kitty") output.append(deleteAllKittyPlacements());
		}
		output.append(preparedKittyScreen.evictedImageDeletion);
		if (regionScroll) {
			// Scroll the region in place: one command instead of rewriting every row it moved. Rows the
			// scroll exposes, and rows that differ from the shifted content, are written below.
			const command = regionScroll.lines > 0 ? `${regionScroll.lines}S` : `${-regionScroll.lines}T`;
			output.append(
				`\x1b[${regionScroll.top + 1};${regionScroll.bottom + 1}r\x1b[${regionScroll.top + 1};1H\x1b[${command}\x1b[r`,
			);
		}

		// Some terminals store Kitty images in the cells they cover (WezTerm, xterm.js's image addon in Orca),
		// so clearing or writing a covered row erases that part of the image. Draw placements after every clear
		// and text write so nothing later intersects them. Terminals that keep images on a separate layer
		// (Kitty, Ghostty) render the same result; text-only frames keep the interleaved output.
		const drawKittyImagesLast = redrawImages && this.imageProtocol === "kitty" && screen.some(isImageLine);
		if (drawKittyImagesLast) {
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && !changedRows[row]) continue;
				output.append(`\x1b[${row + 1};1H\x1b[2K`);
			}
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && !changedRows[row]) continue;
				if (isImageLine(preparedKittyScreen.lines[row] ?? "")) continue;
				output.append(`\x1b[${row + 1};1H${preparedKittyScreen.lines[row] ?? ""}`);
			}
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && !changedRows[row]) continue;
				if (!isImageLine(preparedKittyScreen.lines[row] ?? "")) continue;
				output.append(`\x1b[${row + 1};1H${preparedKittyScreen.lines[row] ?? ""}`);
			}
		} else {
			for (let row = 0; row < height; row++) {
				if (!fullRedraw && !imagesNeedRedraw && !changedRows[row]) continue;
				output.append(`\x1b[${row + 1};1H\x1b[2K${preparedKittyScreen.lines[row] ?? ""}`);
			}
		}

		if (cursorPos) {
			output.append(`\x1b[${cursorPos.row + 1};${Math.min(width, cursorPos.col) + 1}H`);
			output.append(this.getShowHardwareCursor() ? "\x1b[?25h" : "\x1b[?25l");
		} else {
			output.append("\x1b[?25l");
		}
		output.append(END_SYNCHRONIZED_OUTPUT);
		output.flush();

		this.previousScreen = screen;
		this.previousScrollTop = nextLayout.primaryScrollView?.scrollTop ?? 0;
		this.previousPrimaryScrollView = nextLayout.primaryScrollView;
		this.previousScreenWidth = width;
		this.previousScreenHeight = height;
		this.currentLayout = nextLayout;
	}
}
