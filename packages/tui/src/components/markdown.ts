import { Marked, type Token, Tokenizer, type TokenizerExtension, type Tokens } from "marked";
import markedCjkFriendly from "marked-cjk-friendly";
import { renderLatex } from "../latex.ts";
import { getCapabilities, hyperlink, isImageLine } from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { applyBackgroundToLine, cjkPunctuationRegex, flattenLines, visibleWidth, wrapTextWithAnsi } from "../utils.ts";

const STRICT_STRIKETHROUGH_REGEX = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;

class MarkdownTokenizer extends Tokenizer {
	override url(src: string): Tokens.Link | undefined {
		const token = super.url(src);
		if (!token) return undefined;

		// Bare URLs stop at CJK punctuation; explicit links and angle autolinks
		// use separate tokenizers and can still contain these characters.
		const punctuationIndex = token.raw.search(cjkPunctuationRegex);
		return punctuationIndex < 0 ? token : super.url(token.raw.slice(0, punctuationIndex));
	}

	override del(src: string): Tokens.Del | undefined {
		const match = STRICT_STRIKETHROUGH_REGEX.exec(src);
		if (!match) {
			return undefined;
		}

		const text = match[2];
		return {
			type: "del",
			raw: match[0],
			text,
			tokens: this.lexer.inlineTokens(text),
		};
	}
}

interface LatexToken extends Tokens.Generic {
	type: "latex" | "latexBlock";
	text: string;
	pending?: boolean;
}

function isEscaped(source: string, index: number): boolean {
	let backslashes = 0;
	for (let position = index - 1; position >= 0 && source[position] === "\\"; position--) {
		backslashes++;
	}
	return backslashes % 2 === 1;
}

function findClosingDelimiter(source: string, closing: string, start: number): number {
	let index = source.indexOf(closing, start);
	while (index >= 0 && isEscaped(source, index)) {
		index = source.indexOf(closing, index + closing.length);
	}
	return index;
}

function looksLikePendingDollarMath(source: string): boolean {
	return /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);
}

function tokenizeInlineLatex(source: string): LatexToken | undefined {
	let opening = "";
	let closing = "";
	if (source.startsWith("$$")) {
		opening = "$$";
		closing = "$$";
	} else if (source.startsWith("\\(")) {
		opening = "\\(";
		closing = "\\)";
	} else if (source.startsWith("\\[")) {
		opening = "\\[";
		closing = "\\]";
	} else if (source.startsWith("$") && !/^\$\s/.test(source)) {
		opening = "$";
		closing = "$";
	} else {
		return undefined;
	}

	const closingIndex = findClosingDelimiter(source, closing, opening.length);
	if (
		closingIndex >= 0 &&
		opening === "$" &&
		(/\s$/.test(source.slice(opening.length, closingIndex)) ||
			/^\d/.test(source.slice(closingIndex + 1)) ||
			(/^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(source.slice(opening.length, closingIndex)) &&
				/^[A-Za-z_][A-Za-z0-9_]*/.test(source.slice(closingIndex + 1))) ||
			source.slice(opening.length, closingIndex).includes("`"))
	) {
		return undefined;
	}

	if (closingIndex < 0) {
		const pendingSource = source.slice(opening.length);
		// A closed dollar formula cannot span lines, and "$" before a digit is usually currency: neither can
		// be a formula still streaming, so leave the rest of the paragraph to Markdown.
		if (
			opening.startsWith("\\") ||
			(!/^\d/.test(pendingSource) && !pendingSource.includes("\n") && looksLikePendingDollarMath(pendingSource))
		) {
			return { type: "latex", raw: source, text: pendingSource, pending: true };
		}
		return undefined;
	}

	const text = source.slice(opening.length, closingIndex);
	if (!text || text.includes("\n")) {
		return undefined;
	}

	const raw = source.slice(0, closingIndex + closing.length);
	return { type: "latex", raw, text };
}

const TABLE_DELIMITER_ROW_REGEX = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

// A GFM table starts with a header row followed by a delimiter row such as "|---|---|" or "| --- |".
// The header needs a "|" only when the delimiter has none: a pipe-free delimiter without a pipe in the
// header is a thematic break, not a table.
function containsTableStart(source: string): boolean {
	const lines = source.split("\n");
	for (let index = 0; index < lines.length - 1; index++) {
		const delimiterRow = lines[index + 1];
		if ((delimiterRow.includes("|") || lines[index].includes("|")) && TABLE_DELIMITER_ROW_REGEX.test(delimiterRow)) {
			return true;
		}
	}
	return false;
}

function tokenizeBlockLatex(source: string): LatexToken | undefined {
	// Display math never spans a table. Without this check, an unclosed "$$" or "\[" pairs with a later
	// opener or stays pending, swallowing the table. See https://github.com/earendil-works/pi/issues/11159.
	const dollarMatch = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
	if (dollarMatch?.[1] && !containsTableStart(dollarMatch[1])) {
		return { type: "latexBlock", raw: dollarMatch[0], text: dollarMatch[1].trim() };
	}

	const bracketMatch = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
	if (bracketMatch?.[1] && !containsTableStart(bracketMatch[1])) {
		return { type: "latexBlock", raw: bracketMatch[0], text: bracketMatch[1].trim() };
	}

	const pendingBracket = /^ {0,3}\\\[[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingBracket?.[1] && !containsTableStart(pendingBracket[1])) {
		return { type: "latexBlock", raw: pendingBracket[0], text: pendingBracket[1], pending: true };
	}
	const pendingDollar = /^ {0,3}\$\$[ \t]*(?:\n)?([\s\S]*)$/.exec(source);
	if (pendingDollar?.[1] && looksLikePendingDollarMath(pendingDollar[1]) && !containsTableStart(pendingDollar[1])) {
		return { type: "latexBlock", raw: pendingDollar[0], text: pendingDollar[1], pending: true };
	}
	return undefined;
}

const LATEX_MARKDOWN_EXTENSIONS: readonly TokenizerExtension[] = [
	{
		name: "latexBlock",
		level: "block",
		start(source) {
			const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(source);
			return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
		},
		tokenizer: tokenizeBlockLatex,
	},
	{
		name: "latex",
		level: "inline",
		start(source) {
			const indices = [source.indexOf("$"), source.indexOf("\\("), source.indexOf("\\[")].filter(
				(index) => index >= 0,
			);
			return indices.length > 0 ? Math.min(...indices) : undefined;
		},
		tokenizer: tokenizeInlineLatex,
	},
];

function trimPartialClosingFences(tokens: readonly Token[]): void {
	const token = tokens[tokens.length - 1];
	if (token?.type === "list") {
		trimPartialClosingFences(token.items[token.items.length - 1]?.tokens ?? []);
		return;
	}
	if (token?.type === "blockquote") {
		trimPartialClosingFences(token.tokens ?? []);
		return;
	}
	if (token?.type !== "code") {
		return;
	}

	// Trim streamed partial closing fences so code blocks do not shrink/flicker
	// when the final fence character arrives. See https://github.com/earendil-works/pi/issues/5825.
	const marker = /^(`{3,}|~{3,})/.exec(token.raw)?.[1];
	const lastLine = token.raw.split("\n").pop();
	if (!marker || !lastLine || lastLine.length >= marker.length || lastLine !== marker[0]?.repeat(lastLine.length)) {
		return;
	}

	token.text = token.text.slice(0, -lastLine.length).replace(/\n$/, "");
}

const FENCED_CODE_START = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Whether a fenced code block has not received its closing fence yet. marked consumes the closing
 * fence into the token's source, so a block that is still growing runs to the end of the source.
 */
function hasUnterminatedFence(token: Token): boolean {
	if (token.type !== "code") {
		return false;
	}
	const opening = FENCED_CODE_START.exec(token.raw)?.[1];
	if (!opening) {
		return false;
	}
	const trimmed = token.raw.replace(/\n+$/, "");
	const lastLineStart = trimmed.lastIndexOf("\n");
	// A single line is only the opening fence, so the block still waits for its content.
	if (lastLineStart === -1) {
		return true;
	}
	const closing = FENCE_LINE.exec(trimmed.slice(lastLineStart + 1))?.[1];
	return closing === undefined || closing[0] !== opening[0] || closing.length < opening.length;
}

// An unclosed comment runs to the end of an HTML block, as in CommonMark, so streamed comments stay hidden.
const HTML_COMMENT_REGEX = /<!--[\s\S]*?(?:-->|$)/g;

function stripHtmlComments(html: string): string {
	return html.replace(HTML_COMMENT_REGEX, "");
}

/**
 * Remove block HTML tokens that hold only comments, so they render no line. A removed comment between two blank
 * lines, or at the start or end, also drops a blank line, so it leaves no extra gap.
 * See https://github.com/earendil-works/pi/issues/11710.
 */
function removeHtmlCommentBlocks(tokens: Token[]): void {
	for (let i = tokens.length - 1; i >= 0; i--) {
		const token = tokens[i];
		if (token.type === "list") {
			for (const item of token.items) removeHtmlCommentBlocks(item.tokens);
		} else if (token.type === "blockquote") {
			removeHtmlCommentBlocks(token.tokens ?? []);
		} else if (token.type === "html" && stripHtmlComments(token.raw).trim() === "") {
			tokens.splice(i, 1);
			if (tokens[i]?.type === "space" && (i === 0 || tokens[i - 1]?.type === "space")) {
				tokens.splice(i, 1);
			} else if (i === tokens.length && tokens[i - 1]?.type === "space") {
				tokens.splice(--i, 1);
			}
		}
	}
}

const markdownParser = new Marked();
markdownParser.setOptions({
	tokenizer: new MarkdownTokenizer(),
});
markdownParser.use({
	tokenizer: { emStrong: markedCjkFriendly().tokenizer?.emStrong },
	extensions: [...LATEX_MARKDOWN_EXTENSIONS],
});

/**
 * Default text styling for markdown content.
 * Applied to all text unless overridden by markdown formatting.
 */
export interface DefaultTextStyle {
	/** Foreground color function */
	color?: (text: string) => string;
	/** Background color function */
	bgColor?: (text: string) => string;
	/** Bold text */
	bold?: boolean;
	/** Italic text */
	italic?: boolean;
	/** Strikethrough text */
	strikethrough?: boolean;
	/** Underline text */
	underline?: boolean;
}

/**
 * Theme functions for markdown elements.
 * Each function takes text and returns styled text with ANSI codes.
 */
export interface MarkdownTheme {
	heading: (text: string) => string;
	link: (text: string) => string;
	linkUrl: (text: string) => string;
	code: (text: string) => string;
	codeBlock: (text: string) => string;
	codeBlockBorder: (text: string) => string;
	quote: (text: string) => string;
	quoteBorder: (text: string) => string;
	hr: (text: string) => string;
	listBullet: (text: string) => string;
	bold: (text: string) => string;
	italic: (text: string) => string;
	strikethrough: (text: string) => string;
	underline: (text: string) => string;
	/** Highlighted lines of a code block. A Markdown component reuses the result for the same code until invalidate(). */
	highlightCode?: (code: string, lang?: string) => string[];
	/** Prefix applied to each rendered code block line (default: "  ") */
	codeBlockIndent?: string;
}

export interface MarkdownOptions {
	/** Preserve source list markers instead of normalizing them. */
	preserveOrderedListMarkers?: boolean;
	/** Preserve source backslash escapes instead of normalizing escaped punctuation. */
	preserveBackslashEscapes?: boolean;
	/** Transform source Markdown before parsing, with the exact width available for content. */
	transform?: (markdown: string, availableWidth: number) => string;
	/** Render supported LaTeX math expressions as Unicode text (default: true). */
	renderLatex?: boolean;
	/**
	 * Reuse the rendered lines of top-level blocks whose source did not change. Streaming appends
	 * to the source, so this keeps only the growing tail expensive to render instead of re-rendering
	 * every block on each update. Intended for a component that is updated in place while streaming.
	 * Pass a function to follow a component's streaming flag, which also restores full highlighting
	 * once the stream ends.
	 */
	incremental?: boolean | (() => boolean);
	/**
	 * Wait for a streamed table's block to be complete before drawing it. A table's column widths
	 * follow the rows received so far, so a table that is still the last block keeps changing. A
	 * consumer that cannot rewrite a line it already wrote, such as the regular-mode transcript above
	 * the terminal's scrollback, must defer it, or the rows it already wrote keep their first widths.
	 * Defaults to drawing the table as it grows, which a fullscreen transcript that repaints its
	 * viewport can do.
	 */
	deferStreamedTable?: boolean | (() => boolean);
}

interface InlineStyleContext {
	applyText: (text: string) => string;
	stylePrefix: string;
}

/**
 * Number of trailing tokens that stay in the re-lexed tail. A tokenizer can match more once the
 * source grows, and a single append can change the last two top-level tokens of a parse (a list that
 * becomes a setext heading the block before it then absorbs, for example). One token of margin keeps
 * the frozen prefix out of reach of the appended source.
 */
const STREAMED_TAIL_MARGIN = 3;

/**
 * Tokens of a streamed source plus the boundary that appending can no longer change. Everything
 * before `frozenCount` is final, so the next parse only has to lex the rest of the source.
 */
interface StreamedTokens {
	source: string;
	tokens: Token[];
	frozenCount: number;
	/** Source length of the frozen prefix. Measured before comments are dropped, so it stays exact. */
	frozenOffset: number;
}

/** Rendered lines of one top-level token, reused while its rendering inputs are unchanged. */
interface RenderedTokenLines {
	type: string;
	raw: string;
	text: string;
	nextType: string | undefined;
	lines: string[];
}

/** The tokenizer's own text for a token, which can change while its raw source stays the same. */
function tokenText(token: Token): string {
	return "text" in token && typeof token.text === "string" ? token.text : "";
}

export class Markdown implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private defaultTextStyle?: DefaultTextStyle;
	private theme: MarkdownTheme;
	private options: MarkdownOptions;
	private defaultStylePrefix?: string;

	// Cache for rendered output
	private cachedText?: string;
	private cachedWidth?: number;
	private cachedLines?: string[];
	// Whether the last render saw a streamed source: a streamed code block is not highlighted yet and a
	// streamed table may wait for its block, so both flags decide the output and belong in the cache key.
	private cachedStreaming?: boolean;
	private cachedTableDeferred?: boolean;
	// Parsed tokens depend only on the source, so they survive theme and width invalidation. Held weakly: a token tree is
	// about ten times the size of its source, and every message of a long transcript keeps a Markdown component. The
	// tokens survive a burst of re-renders, such as a theme preview, and are collected afterwards.
	private cachedTokens?: WeakRef<{ source: string; tokens: Token[] }>;
	// Tokens of the last parse of a streamed source, with the boundary that appending cannot change.
	// Held strongly: it only exists while a component is updated in place, and dropping it would turn
	// every update back into a parse of the whole source.
	private streamedTokens?: StreamedTokens;
	// Reference definitions resolve links in blocks that were parsed before them, so a parse that
	// defined links cannot be split, and its rendered lines are not reusable by block source alone.
	private hasLinkDefinitions = false;
	// Rendered lines per top-level token while streaming. Entries are matched by the token's source,
	// type and text, so appending to the source only re-renders the tokens that changed.
	private cachedTokenLines?: { width: number; entries: RenderedTokenLines[] };
	// Highlighted code of the last render, keyed by language and source, so a resize or a new spacing
	// for a block reuses it instead of highlighting the block again.
	private highlightedCode = new Map<string, string[]>();

	constructor(
		text: string,
		paddingX: number,
		paddingY: number,
		theme: MarkdownTheme,
		defaultTextStyle?: DefaultTextStyle,
		options?: MarkdownOptions,
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.theme = theme;
		this.defaultTextStyle = defaultTextStyle;
		this.options = options ? { ...options } : {};
	}

	setText(text: string): void {
		this.text = text;
		// Keep the per-token memo: streaming changes only the trailing blocks, which the memo skips. The
		// rendered lines cannot be kept even for the same text, because a transform may depend on state
		// outside it, such as a message that is no longer streaming.
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	invalidate(): void {
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
		// Rendered token lines, the styled prefix and highlighted code all carry theme colors.
		this.cachedTokenLines = undefined;
		this.highlightedCode.clear();
		this.defaultStylePrefix = undefined;
	}

	/**
	 * Drop the parse and every rendered line. The source stays, so the next render rebuilds the same
	 * output. Used by the main-screen renderer once transcript lines are no longer cached.
	 */
	releaseRenderCache(): void {
		this.invalidate();
		// A token tree is about ten times the size of its source and only pays off while streaming.
		this.cachedTokens = undefined;
		this.streamedTokens = undefined;
	}

	/** Whether the source is being appended to in place, which makes the tail-only parse and deferred highlighting pay off. */
	private isIncremental(): boolean {
		const incremental = this.options.incremental;
		return typeof incremental === "function" ? incremental() : incremental === true;
	}

	/** Whether a streamed table waits for its block to be complete, because the consumer cannot rewrite rows. */
	private defersStreamedTable(): boolean {
		const defer = this.options.deferStreamedTable;
		return typeof defer === "function" ? defer() : defer === true;
	}

	/**
	 * Parse the source, lexing only the tail when the last parse already covered a prefix of it.
	 * Appending can only change the last token of the previous parse, so everything before it is kept.
	 */
	private lexTokens(source: string): Token[] {
		const cached = this.cachedTokens?.deref();
		if (cached?.source === source) {
			return cached.tokens;
		}

		const streamed = this.streamedTokens;
		if (streamed?.source === source) {
			return streamed.tokens;
		}

		if (streamed && this.canReuseStreamedTokens(streamed, source)) {
			const tail = markdownParser.lexer(source.slice(streamed.frozenOffset));
			// A definition in the tail resolves references in the frozen prefix, which would keep stale
			// inline tokens. Only newly defined links matter here, not references to them.
			if (Object.keys(tail.links).length === 0) {
				// The boundary is measured before the tail is cleaned, and only the tail is cleaned: the
				// frozen prefix holds no HTML token (see {@link streamedPrefix}), so nothing in it is
				// dropped and walking the whole token list would only cost time on every frame.
				const prefix = this.streamedPrefix(streamed, tail);
				const tokens = streamed.tokens.slice(0, streamed.frozenCount);
				removeHtmlCommentBlocks(tail);
				for (const token of tail) {
					tokens.push(token);
				}
				trimPartialClosingFences(tokens);
				this.hasLinkDefinitions = false;
				this.rememberStreamedTokens(source, tokens, prefix);
				return tokens;
			}
		}

		const parsed = markdownParser.lexer(source);
		trimPartialClosingFences(parsed);
		const prefix = this.streamedPrefix(undefined, parsed);
		removeHtmlCommentBlocks(parsed);
		this.cachedTokens = new WeakRef({ source, tokens: parsed });
		this.hasLinkDefinitions = Object.keys(parsed.links).length > 0;
		this.rememberStreamedTokens(source, parsed, prefix);
		return parsed;
	}

	/** Whether appending to the parsed source leaves its frozen prefix untouched. */
	private canReuseStreamedTokens(streamed: StreamedTokens, source: string): boolean {
		return (
			!this.hasLinkDefinitions &&
			source.length > streamed.source.length &&
			// Slicing and comparing beats startsWith here: this runs on every streamed frame, and
			// startsWith walks the whole frozen prefix (hundreds of KB) character by character.
			source.slice(0, streamed.source.length) === streamed.source &&
			// The frozen prefix is known to have none; only the appended text can add one.
			source.indexOf("\r", streamed.source.length) === -1
		);
	}

	/**
	 * The prefix that the next update will not re-lex: `count` tokens covering `offset` characters of
	 * the source. The offset is summed from the uncleaned tokens, because `removeHtmlCommentBlocks()`
	 * drops tokens whose raw text stays in the source; a frozen prefix holds no HTML token, so nothing
	 * in it is ever dropped.
	 */
	private streamedPrefix(
		streamed: StreamedTokens | undefined,
		tail: Token[],
	): { count: number; offset: number } | undefined {
		const frozenTail = Math.max(0, tail.length - STREAMED_TAIL_MARGIN);
		const count = (streamed?.frozenCount ?? 0) + frozenTail;
		// Without an incremental consumer the cache would only retain tokens.
		if (!this.isIncremental() || count < 1) return undefined;
		let offset = streamed?.frozenOffset ?? 0;
		for (let i = 0; i < frozenTail; i++) {
			const token = tail[i]!;
			// An HTML block can absorb the lines that follow it, so appending can change how it parses,
			// and a comment dropped from it would stop the frozen tokens' raw text from adding up to the
			// source. A carriage return breaks that sum too, because the lexer normalizes line endings.
			if (token.type === "html" || token.raw.includes("\r")) return undefined;
			offset += token.raw.length;
		}
		return { count, offset };
	}

	/**
	 * Keep the parse for the next update. Only the trailing tokens can change when the source grows,
	 * so everything before {@link streamedPrefix}'s boundary is reused as is.
	 */
	private rememberStreamedTokens(
		source: string,
		tokens: Token[],
		prefix: { count: number; offset: number } | undefined,
	): void {
		this.streamedTokens = prefix
			? { source, tokens, frozenCount: prefix.count, frozenOffset: prefix.offset }
			: undefined;
	}

	render(width: number): readonly string[] {
		const streaming = this.isIncremental();
		const tableDeferred = streaming && this.defersStreamedTable();
		// Check cache
		if (
			this.cachedLines &&
			this.cachedText === this.text &&
			this.cachedWidth === width &&
			this.cachedStreaming === streaming &&
			this.cachedTableDeferred === tableDeferred
		) {
			return this.cachedLines;
		}

		// Calculate available width for content (subtract horizontal padding)
		const contentWidth = Math.max(1, width - this.paddingX * 2);
		const text = this.options.transform?.(this.text, contentWidth) ?? this.text;

		// Don't render anything if there's no actual text
		if (!text || text.trim() === "") {
			const result: string[] = [];
			// Update cache
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedStreaming = streaming;
			this.cachedTableDeferred = tableDeferred;
			this.cachedLines = result;
			return result;
		}

		// Replace tabs with 3 spaces for consistent rendering
		const normalizedText = text.replace(/\t/g, "   ");

		// Parse markdown to HTML-like tokens
		const tokens = this.lexTokens(normalizedText);

		// Convert tokens into fully styled, wrapped, and padded lines. While incremental, reuse the
		// final lines of blocks whose source is unchanged so only the growing tail is re-rendered.
		// Blocks parsed before a reference definition resolve their links through it, which their own
		// source does not show, so nothing is reusable once the source defines links.
		const incremental = streaming && !this.hasLinkDefinitions;
		if (!incremental) {
			this.cachedTokenLines = undefined;
		}
		const reusableTokens =
			incremental && this.cachedTokenLines?.width === width ? this.cachedTokenLines.entries : undefined;
		const nextTokenLines = incremental ? ([] as RenderedTokenLines[]) : undefined;
		const contentLines: string[] = [];
		const leftMargin = " ".repeat(this.paddingX);
		const rightMargin = " ".repeat(this.paddingX);
		const bgFn = this.defaultTextStyle?.bgColor;

		for (let i = 0; i < tokens.length; i++) {
			const token = tokens[i];
			const nextTokenType = tokens[i + 1]?.type;
			const text = tokenText(token);
			// A table's columns follow the rows received so far, so a growing table keeps changing. A consumer
			// that cannot rewrite rows already written leaves it undrawn until a following block or the end
			// of the stream makes it final, then lays it out once.
			const deferredTable = tableDeferred && token.type === "table" && i === tokens.length - 1;
			const previous = reusableTokens?.[i];
			if (
				nextTokenLines &&
				previous?.type === token.type &&
				previous.raw === token.raw &&
				previous.text === text &&
				previous.nextType === nextTokenType
			) {
				nextTokenLines.push(previous);
				for (const line of previous.lines) {
					contentLines.push(line);
				}
				continue;
			}

			const tokenLines: string[] = [];
			for (const line of deferredTable ? [] : this.renderToken(token, contentWidth, nextTokenType)) {
				// Image lines skip wrapping, so split them here: hard breaks after an image must stay separate rows.
				for (const part of isImageLine(line) ? line.split("\n") : [line]) {
					if (isImageLine(part)) {
						tokenLines.push(part);
						continue;
					}
					for (const wrappedLine of wrapTextWithAnsi(part, contentWidth)) {
						const lineWithMargins = leftMargin + wrappedLine + rightMargin;
						if (bgFn) {
							tokenLines.push(applyBackgroundToLine(lineWithMargins, width, bgFn));
						} else {
							const paddingNeeded = Math.max(0, width - visibleWidth(lineWithMargins));
							tokenLines.push(lineWithMargins + " ".repeat(paddingNeeded));
						}
					}
				}
			}
			flattenLines(tokenLines);
			nextTokenLines?.push({ type: token.type, raw: token.raw, text, nextType: nextTokenType, lines: tokenLines });
			for (const line of tokenLines) {
				contentLines.push(line);
			}
		}

		if (nextTokenLines) {
			this.cachedTokenLines = { width, entries: nextTokenLines };
		}

		// Add top/bottom padding (empty lines)
		const emptyLine = " ".repeat(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const line = bgFn ? applyBackgroundToLine(emptyLine, width, bgFn) : emptyLine;
			emptyLines.push(line);
		}

		// Combine top padding, content, and bottom padding. Without vertical padding the content
		// array is already the result, so a streaming message avoids copying every line again.
		const result = emptyLines.length === 0 ? contentLines : emptyLines.concat(contentLines, emptyLines);

		// Update cache
		this.cachedText = this.text;
		this.cachedWidth = width;
		this.cachedStreaming = streaming;
		this.cachedTableDeferred = tableDeferred;
		this.cachedLines = result;

		return result.length > 0 ? result : [""];
	}

	/**
	 * Apply default text style to a string.
	 * This is the base styling applied to all text content.
	 * NOTE: Background color is NOT applied here - it's applied at the padding stage
	 * to ensure it extends to the full line width.
	 */
	private applyDefaultStyle(text: string): string {
		if (!this.defaultTextStyle) {
			return text;
		}

		let styled = text;

		// Apply foreground color (NOT background - that's applied at padding stage)
		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		// Apply text decorations using this.theme
		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		return styled;
	}

	private getDefaultStylePrefix(): string {
		if (!this.defaultTextStyle) {
			return "";
		}

		if (this.defaultStylePrefix !== undefined) {
			return this.defaultStylePrefix;
		}

		const sentinel = "\u0000";
		let styled = sentinel;

		if (this.defaultTextStyle.color) {
			styled = this.defaultTextStyle.color(styled);
		}

		if (this.defaultTextStyle.bold) {
			styled = this.theme.bold(styled);
		}
		if (this.defaultTextStyle.italic) {
			styled = this.theme.italic(styled);
		}
		if (this.defaultTextStyle.strikethrough) {
			styled = this.theme.strikethrough(styled);
		}
		if (this.defaultTextStyle.underline) {
			styled = this.theme.underline(styled);
		}

		const sentinelIndex = styled.indexOf(sentinel);
		this.defaultStylePrefix = sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
		return this.defaultStylePrefix;
	}

	/** Style plain block text with the enclosing context (e.g. a blockquote's), else the default text style. */
	private applyBlockTextStyle(text: string, styleContext?: InlineStyleContext): string {
		return styleContext ? styleContext.applyText(text) : this.applyDefaultStyle(text);
	}

	private getStylePrefix(styleFn: (text: string) => string): string {
		const sentinel = "\u0000";
		const styled = styleFn(sentinel);
		const sentinelIndex = styled.indexOf(sentinel);
		return sentinelIndex >= 0 ? styled.slice(0, sentinelIndex) : "";
	}

	private getDefaultInlineStyleContext(): InlineStyleContext {
		return {
			applyText: (text: string) => this.applyDefaultStyle(text),
			stylePrefix: this.getDefaultStylePrefix(),
		};
	}

	private renderToken(
		token: Token,
		width: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];

		switch (token.type) {
			case "heading": {
				const headingLevel = token.depth;
				const headingPrefix = `${"#".repeat(headingLevel)} `;

				// Build a heading-specific style context so inline tokens (codespan, bold, etc.)
				// restore heading styling after their own ANSI resets instead of falling back to
				// the default text style.
				let headingStyleFn: (text: string) => string;
				if (headingLevel === 1) {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(this.theme.underline(text)));
				} else {
					headingStyleFn = (text: string) => this.theme.heading(this.theme.bold(text));
				}

				const headingStyleContext: InlineStyleContext = {
					applyText: headingStyleFn,
					stylePrefix: this.getStylePrefix(headingStyleFn),
				};

				const headingText = this.renderInlineTokens(token.tokens || [], headingStyleContext);
				const styledHeading = headingLevel >= 3 ? headingStyleFn(headingPrefix) + headingText : headingText;
				lines.push(styledHeading);
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after headings (unless space token follows)
				}
				break;
			}

			case "paragraph": {
				const paragraphText = this.renderInlineTokens(token.tokens || [], styleContext);
				lines.push(paragraphText);
				// Don't add spacing if next token is space or list
				if (nextTokenType && nextTokenType !== "list" && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "text":
				lines.push(this.renderInlineTokens([token], styleContext));
				break;

			case "latexBlock": {
				const latexToken = token as LatexToken;
				let rendered =
					!latexToken.pending && this.options.renderLatex !== false
						? renderLatex(latexToken.text, { display: true })
						: undefined;
				// A 2D layout cannot be wrapped row by row; fall back to the raw source when it does not fit.
				if (rendered === undefined || rendered.split("\n").some((line) => visibleWidth(line) > width)) {
					rendered = latexToken.raw.trim();
				}
				for (const line of rendered.split("\n")) {
					lines.push(this.applyBlockTextStyle(line, styleContext));
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push("");
				}
				break;
			}

			case "code": {
				const indent = this.theme.codeBlockIndent ?? "  ";
				// While streaming, a block whose closing fence has not arrived keeps growing, and the
				// highlighter would run over the whole block again on every update. Style it plainly until the
				// block is complete, then highlight it once; the block memo keeps the result afterwards.
				const deferred = this.isIncremental() && hasUnterminatedFence(token);
				lines.push(this.theme.codeBlockBorder(`\`\`\`${token.lang || ""}`));
				if (this.theme.highlightCode && !deferred) {
					const key = `${token.lang ?? ""}\0${token.text}`;
					let highlighted = this.highlightedCode.get(key);
					if (!highlighted) {
						highlighted = this.theme.highlightCode(token.text, token.lang);
						this.highlightedCode.set(key, highlighted);
					}
					for (const hlLine of highlighted) {
						lines.push(`${indent}${hlLine}`);
					}
				} else {
					// Split code by newlines and style each line
					const codeLines = token.text.split("\n");
					for (const codeLine of codeLines) {
						lines.push(`${indent}${this.theme.codeBlock(codeLine)}`);
					}
				}
				lines.push(this.theme.codeBlockBorder("```"));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after code blocks (unless space token follows)
				}
				break;
			}

			case "list": {
				const listLines = this.renderList(token as Tokens.List, 0, width, styleContext);
				lines.push(...listLines);
				// Don't add spacing after lists if a space token follows
				// (the space token will handle it)
				break;
			}

			case "table": {
				const tableLines = this.renderTable(token as Tokens.Table, width, nextTokenType, styleContext);
				lines.push(...tableLines);
				break;
			}

			case "blockquote": {
				const quoteStyle = (text: string) => this.theme.quote(this.theme.italic(text));
				const quoteStylePrefix = this.getStylePrefix(quoteStyle);
				const applyQuoteStyle = (line: string): string => {
					if (!quoteStylePrefix) {
						return quoteStyle(line);
					}
					const lineWithReappliedStyle = line.replace(/\x1b\[0m/g, `\x1b[0m${quoteStylePrefix}`);
					return quoteStyle(lineWithReappliedStyle);
				};

				// With no room for another border ("│ " plus at least one content column), render the
				// nested content without one. Otherwise each extra level re-wraps every child line at
				// width 1 and the output grows exponentially with nesting depth.
				if (width < 3) {
					const quoteTokens = token.tokens || [];
					for (let i = 0; i < quoteTokens.length; i++) {
						for (const line of this.renderToken(quoteTokens[i], width, quoteTokens[i + 1]?.type, styleContext)) {
							lines.push(line);
						}
					}
					break;
				}

				// Calculate available width for quote content (subtract border "│ " = 2 chars)
				const quoteContentWidth = width - 2;

				// Blockquotes contain block-level tokens (paragraph, list, code, etc.), so render
				// children with renderToken() instead of renderInlineTokens().
				// Default message style should not apply inside blockquotes.
				const quoteInlineStyleContext: InlineStyleContext = {
					applyText: (text: string) => text,
					stylePrefix: quoteStylePrefix,
				};
				const quoteTokens = token.tokens || [];
				const renderedQuoteLines: string[] = [];
				for (let i = 0; i < quoteTokens.length; i++) {
					const quoteToken = quoteTokens[i];
					const nextQuoteToken = quoteTokens[i + 1];
					for (const line of this.renderToken(
						quoteToken,
						quoteContentWidth,
						nextQuoteToken?.type,
						quoteInlineStyleContext,
					)) {
						renderedQuoteLines.push(line);
					}
				}

				// Avoid rendering an extra empty quote line before the outer blockquote spacing.
				while (renderedQuoteLines.length > 0 && renderedQuoteLines[renderedQuoteLines.length - 1] === "") {
					renderedQuoteLines.pop();
				}

				for (const quoteLine of renderedQuoteLines) {
					const styledLine = applyQuoteStyle(quoteLine);
					const wrappedLines = wrapTextWithAnsi(styledLine, quoteContentWidth);
					for (const wrappedLine of wrappedLines) {
						lines.push(this.theme.quoteBorder("│ ") + wrappedLine);
					}
				}
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after blockquotes (unless space token follows)
				}
				break;
			}

			case "hr":
				lines.push(this.theme.hr("─".repeat(Math.min(width, 80))));
				if (nextTokenType && nextTokenType !== "space") {
					lines.push(""); // Add spacing after horizontal rules (unless space token follows)
				}
				break;

			case "html":
				// Render HTML as plain text (escaped for terminal), without its comments
				if ("raw" in token && typeof token.raw === "string") {
					lines.push(this.applyBlockTextStyle(stripHtmlComments(token.raw).trim(), styleContext));
				}
				break;

			case "space":
				// Space tokens represent blank lines in markdown
				lines.push("");
				break;

			default:
				// Handle any other token types as plain text
				if ("text" in token && typeof token.text === "string") {
					lines.push(token.text);
				}
		}

		return lines;
	}

	private renderInlineTokens(tokens: Token[], styleContext?: InlineStyleContext): string {
		let result = "";
		const resolvedStyleContext = styleContext ?? this.getDefaultInlineStyleContext();
		const { applyText, stylePrefix } = resolvedStyleContext;
		const applyTextWithNewlines = (text: string): string => {
			const segments: string[] = text.split("\n");
			return segments.map((segment: string) => applyText(segment)).join("\n");
		};

		// After a skipped HTML comment, drop the next text's leading space if the text before ended with one,
		// so "a <!-- c --> b" renders as "a b".
		let dropLeadingSpace = false;
		for (let i = 0; i < tokens.length; i++) {
			let token = tokens[i];
			if (dropLeadingSpace && token.type === "text" && !token.tokens?.length && /^[ \t]/.test(token.text)) {
				token = { ...token, text: token.text.replace(/^[ \t]+/, "") };
			}
			dropLeadingSpace = false;
			switch (token.type) {
				case "latex": {
					const latexToken = token as LatexToken;
					const rendered =
						!latexToken.pending && this.options.renderLatex !== false
							? (renderLatex(latexToken.text) ?? latexToken.raw)
							: latexToken.raw;
					result += applyTextWithNewlines(rendered);
					break;
				}

				case "escape":
					result += applyTextWithNewlines(this.options.preserveBackslashEscapes ? token.raw : token.text);
					break;

				case "text":
					// Text tokens in list items can have nested tokens for inline formatting
					if (token.tokens && token.tokens.length > 0) {
						result += this.renderInlineTokens(token.tokens, resolvedStyleContext);
					} else {
						result += applyTextWithNewlines(token.text);
					}
					break;

				case "paragraph":
					// Paragraph tokens contain nested inline tokens
					result += this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					break;

				case "strong": {
					const boldContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.bold(boldContent) + stylePrefix;
					break;
				}

				case "em": {
					const italicContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.italic(italicContent) + stylePrefix;
					break;
				}

				case "codespan":
					result += this.theme.code(token.text) + stylePrefix;
					break;

				case "link": {
					const linkText = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					const styledLink = this.theme.link(this.theme.underline(linkText));
					if (getCapabilities().hyperlinks) {
						// OSC 8: render as a clickable hyperlink. The URL is not printed inline,
						// so we always show only the link text regardless of whether it matches href.
						result += hyperlink(styledLink, token.href) + stylePrefix;
					} else {
						// Fallback: print URL in parentheses when text differs from href.
						// Compare raw token.text (not styled) against href for the equality check.
						// For mailto: links strip the prefix (autolinked emails use text="foo@bar.com"
						// but href="mailto:foo@bar.com").
						const hrefForComparison = token.href.startsWith("mailto:") ? token.href.slice(7) : token.href;
						if (token.text === token.href || token.text === hrefForComparison) {
							result += styledLink + stylePrefix;
						} else {
							result += styledLink + this.theme.linkUrl(` (${token.href})`) + stylePrefix;
						}
					}
					break;
				}

				case "br":
					result += "\n";
					break;

				case "del": {
					const delContent = this.renderInlineTokens(token.tokens || [], resolvedStyleContext);
					result += this.theme.strikethrough(delContent) + stylePrefix;
					break;
				}

				case "html":
					// Render inline HTML as plain text; comments are hidden
					if (token.raw.startsWith("<!--")) {
						dropLeadingSpace = i === 0 || /[ \t]$/.test(tokens[i - 1].raw);
					} else {
						result += applyTextWithNewlines(token.raw);
					}
					break;

				default:
					// Handle any other inline token types as plain text
					if ("text" in token && typeof token.text === "string") {
						result += applyTextWithNewlines(token.text);
					}
			}
		}

		while (stylePrefix && result.endsWith(stylePrefix)) {
			result = result.slice(0, -stylePrefix.length);
		}

		return result;
	}

	private getOrderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})(\d{1,9}[.)])[ \t]+/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	private getUnorderedListMarker(item: Tokens.ListItem): string | undefined {
		const match = /^(?: {0,3})([-+*])(?:[ \t]+|(?=\r?\n|$))/.exec(item.raw);
		return match ? `${match[1]} ` : undefined;
	}

	/**
	 * Render a list with proper nesting support
	 */
	private renderList(token: Tokens.List, depth: number, width: number, styleContext?: InlineStyleContext): string[] {
		const lines: string[] = [];
		const indent = "    ".repeat(depth);
		// Use the list's start property (defaults to 1 for ordered lists)
		const startNumber = typeof token.start === "number" ? token.start : 1;

		for (let i = 0; i < token.items.length; i++) {
			const item = token.items[i];
			const isLastItem = i === token.items.length - 1;
			const bullet = token.ordered
				? this.options.preserveOrderedListMarkers
					? (this.getOrderedListMarker(item) ?? `${startNumber + i}. `)
					: `${startNumber + i}. `
				: this.options.preserveOrderedListMarkers
					? (this.getUnorderedListMarker(item) ?? "- ")
					: "- ";
			const taskMarker = item.task ? `[${item.checked ? "x" : " "}] ` : "";
			const marker = bullet + taskMarker;
			const firstPrefix = indent + this.theme.listBullet(marker) + (styleContext?.stylePrefix ?? "");
			const continuationPrefix = indent + " ".repeat(visibleWidth(marker));
			const itemWidth = Math.max(1, width - visibleWidth(firstPrefix));
			let renderedAnyLine = false;

			for (const itemToken of item.tokens) {
				if (itemToken.type === "list") {
					lines.push(...this.renderList(itemToken as Tokens.List, depth + 1, width, styleContext));
					renderedAnyLine = true;
					continue;
				}

				const itemLines = this.renderToken(itemToken, itemWidth, undefined, styleContext);
				for (const line of itemLines) {
					for (const wrappedLine of wrapTextWithAnsi(line, itemWidth)) {
						const linePrefix = renderedAnyLine ? continuationPrefix : firstPrefix;
						lines.push(linePrefix + wrappedLine);
						renderedAnyLine = true;
					}
				}
			}

			if (!renderedAnyLine) {
				lines.push(firstPrefix);
			}

			if (token.loose && !isLastItem) {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Get the visible width of the longest word in a string.
	 */
	private getLongestWordWidth(text: string, maxWidth?: number): number {
		const words = text.split(/\s+/).filter((word) => word.length > 0);
		let longest = 0;
		for (const word of words) {
			longest = Math.max(longest, visibleWidth(word));
		}
		if (maxWidth === undefined) {
			return longest;
		}
		return Math.min(longest, maxWidth);
	}

	/**
	 * Wrap a table cell to fit into a column.
	 *
	 * Delegates to wrapTextWithAnsi() so ANSI codes + long tokens are handled
	 * consistently with the rest of the renderer.
	 */
	private wrapCellText(text: string, maxWidth: number, stylePrefix = ""): string[] {
		const lines = wrapTextWithAnsi(text, Math.max(1, maxWidth));
		return lines.map((line, index) => {
			// Reset text styles after each non-final fragment, then restore the surrounding style before padding and borders.
			const styleReset = index < lines.length - 1 ? "\x1b[22;23;24;25;27;28;29;39m" : "";
			return `${line}${styleReset}${stylePrefix}`;
		});
	}

	/**
	 * Render a table with width-aware cell wrapping.
	 * Cells that don't fit are wrapped to multiple lines.
	 */
	private renderTable(
		token: Tokens.Table,
		availableWidth: number,
		nextTokenType?: string,
		styleContext?: InlineStyleContext,
	): string[] {
		const lines: string[] = [];
		const numCols = token.header.length;

		if (numCols === 0) {
			return lines;
		}

		// Calculate border overhead: "│ " + (n-1) * " │ " + " │"
		// = 2 + (n-1) * 3 + 2 = 3n + 1
		const borderOverhead = 3 * numCols + 1;
		const availableForCells = availableWidth - borderOverhead;
		if (availableForCells < numCols) {
			// Too narrow to render a stable table. Fall back to raw markdown.
			const fallbackLines = token.raw ? wrapTextWithAnsi(token.raw, availableWidth) : [];
			if (nextTokenType && nextTokenType !== "space") {
				fallbackLines.push("");
			}
			return fallbackLines;
		}

		const maxUnbrokenWordWidth = 30;

		// Render every cell once: a table that grows is laid out again on each frame, and the natural
		// widths, the column fit, and the rows below all read the same styled text.
		const headerTexts = token.header.map((cell) => this.renderInlineTokens(cell.tokens || [], styleContext));
		const rowTexts = token.rows.map((row) =>
			row.map((cell) => this.renderInlineTokens(cell.tokens || [], styleContext)),
		);

		// Calculate natural column widths (what each column needs without constraints)
		const naturalWidths: number[] = [];
		const minWordWidths: number[] = [];
		for (let i = 0; i < numCols; i++) {
			const headerText = headerTexts[i];
			naturalWidths[i] = visibleWidth(headerText);
			minWordWidths[i] = Math.max(1, this.getLongestWordWidth(headerText, maxUnbrokenWordWidth));
		}
		for (const cells of rowTexts) {
			for (let i = 0; i < cells.length; i++) {
				const cellText = cells[i];
				naturalWidths[i] = Math.max(naturalWidths[i] || 0, visibleWidth(cellText));
				minWordWidths[i] = Math.max(
					minWordWidths[i] || 1,
					this.getLongestWordWidth(cellText, maxUnbrokenWordWidth),
				);
			}
		}

		let minColumnWidths = minWordWidths;
		let minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);

		if (minCellsWidth > availableForCells) {
			minColumnWidths = new Array(numCols).fill(1);
			const remaining = availableForCells - numCols;

			if (remaining > 0) {
				const totalWeight = minWordWidths.reduce((total, width) => total + Math.max(0, width - 1), 0);
				const growth = minWordWidths.map((width) => {
					const weight = Math.max(0, width - 1);
					return totalWeight > 0 ? Math.floor((weight / totalWeight) * remaining) : 0;
				});

				for (let i = 0; i < numCols; i++) {
					minColumnWidths[i] += growth[i] ?? 0;
				}

				const allocated = growth.reduce((total, width) => total + width, 0);
				let leftover = remaining - allocated;
				for (let i = 0; leftover > 0 && i < numCols; i++) {
					minColumnWidths[i]++;
					leftover--;
				}
			}

			minCellsWidth = minColumnWidths.reduce((a, b) => a + b, 0);
		}

		// Calculate column widths that fit within available width
		const totalNaturalWidth = naturalWidths.reduce((a, b) => a + b, 0) + borderOverhead;
		let columnWidths: number[];

		if (totalNaturalWidth <= availableWidth) {
			// Everything fits naturally
			columnWidths = naturalWidths.map((width, index) => Math.max(width, minColumnWidths[index]));
		} else {
			// Need to shrink columns to fit
			const totalGrowPotential = naturalWidths.reduce((total, width, index) => {
				return total + Math.max(0, width - minColumnWidths[index]);
			}, 0);
			const extraWidth = Math.max(0, availableForCells - minCellsWidth);
			columnWidths = minColumnWidths.map((minWidth, index) => {
				const naturalWidth = naturalWidths[index];
				const minWidthDelta = Math.max(0, naturalWidth - minWidth);
				let grow = 0;
				if (totalGrowPotential > 0) {
					grow = Math.floor((minWidthDelta / totalGrowPotential) * extraWidth);
				}
				return minWidth + grow;
			});

			// Adjust for rounding errors - distribute remaining space
			const allocated = columnWidths.reduce((a, b) => a + b, 0);
			let remaining = availableForCells - allocated;
			while (remaining > 0) {
				let grew = false;
				for (let i = 0; i < numCols && remaining > 0; i++) {
					if (columnWidths[i] < naturalWidths[i]) {
						columnWidths[i]++;
						remaining--;
						grew = true;
					}
				}
				if (!grew) {
					break;
				}
			}
		}

		// Render top border
		const topBorderCells = columnWidths.map((w) => "─".repeat(w));
		lines.push(`┌─${topBorderCells.join("─┬─")}─┐`);

		// Render header with wrapping
		const headerCellLines: string[][] = headerTexts.map((text, i) =>
			this.wrapCellText(text, columnWidths[i], styleContext?.stylePrefix),
		);
		const headerLineCount = Math.max(...headerCellLines.map((c) => c.length));

		for (let lineIdx = 0; lineIdx < headerLineCount; lineIdx++) {
			const rowParts = headerCellLines.map((cellLines, colIdx) => {
				const text = cellLines[lineIdx] || "";
				const padded = text + " ".repeat(Math.max(0, columnWidths[colIdx] - visibleWidth(text)));
				return this.theme.bold(padded);
			});
			lines.push(`│ ${rowParts.join(" │ ")} │`);
		}

		// Render separator
		const separatorCells = columnWidths.map((w) => "─".repeat(w));
		const separatorLine = `├─${separatorCells.join("─┼─")}─┤`;
		lines.push(separatorLine);

		// Render rows with wrapping
		for (let rowIndex = 0; rowIndex < rowTexts.length; rowIndex++) {
			const rowCellLines: string[][] = rowTexts[rowIndex].map((text, i) =>
				this.wrapCellText(text, columnWidths[i], styleContext?.stylePrefix),
			);
			const rowLineCount = Math.max(...rowCellLines.map((c) => c.length));

			for (let lineIdx = 0; lineIdx < rowLineCount; lineIdx++) {
				const rowParts = rowCellLines.map((cellLines, colIdx) => {
					const text = cellLines[lineIdx] || "";
					return text + " ".repeat(Math.max(0, columnWidths[colIdx] - visibleWidth(text)));
				});
				lines.push(`│ ${rowParts.join(" │ ")} │`);
			}

			if (rowIndex < rowTexts.length - 1) {
				lines.push(separatorLine);
			}
		}

		// Render bottom border
		const bottomBorderCells = columnWidths.map((w) => "─".repeat(w));
		lines.push(`└─${bottomBorderCells.join("─┴─")}─┘`);

		if (nextTokenType && nextTokenType !== "space") {
			lines.push(""); // Add spacing after table
		}
		return lines;
	}
}
