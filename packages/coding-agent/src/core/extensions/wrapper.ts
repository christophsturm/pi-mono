/**
 * Tool wrappers for extensions.
 */

import type { AgentTool, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { ExtensionRunner } from "./runner.js";
import type { RegisteredTool, ToolCallEventResult } from "./types.js";

const legacySignatureWarningKeys = new Set<string>();
const LEGACY_SIGNATURE_ERROR_PATTERNS: RegExp[] = [
	/onupdate is not a function/i,
	/signal\.(add|remove)eventlistener is not a function/i,
	/expected signal .*instance of abortsignal/i,
	/value of "this" must be of type abortsignal/i,
];

type LegacyToolExecute = (
	toolCallId: string,
	params: unknown,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	ctx: ReturnType<ExtensionRunner["createContext"]>,
	signal: AbortSignal | undefined,
) => Promise<unknown>;

function isLegacySignatureError(error: unknown): error is Error {
	if (!(error instanceof Error)) {
		return false;
	}
	return LEGACY_SIGNATURE_ERROR_PATTERNS.some((pattern) => pattern.test(error.message));
}

function warnLegacySignatureOnce(registeredTool: RegisteredTool, error: Error): void {
	const key = `${registeredTool.extensionPath}:${registeredTool.definition.name}`;
	if (legacySignatureWarningKeys.has(key)) {
		return;
	}
	legacySignatureWarningKeys.add(key);
	console.warn(
		`Extension tool "${registeredTool.definition.name}" from ${registeredTool.extensionPath} uses legacy execute signature ` +
			`(toolCallId, params, onUpdate, ctx, signal). Recovered by retrying with legacy argument order after ` +
			`"${error.message}". Please update to execute(toolCallId, params, signal, onUpdate, ctx).`,
	);
}

function buildLegacyRecoveryFailureError(registeredTool: RegisteredTool, legacyError: unknown): Error {
	const detail = legacyError instanceof Error ? legacyError.message : String(legacyError);
	return new Error(
		`Extension tool "${registeredTool.definition.name}" from ${registeredTool.extensionPath} appears to use the ` +
			`legacy execute signature. Pi retried with legacy argument order, but execution still failed: ${detail}`,
	);
}

/**
 * Wrap a RegisteredTool into an AgentTool.
 * Uses the runner's createContext() for consistent context across tools and event handlers.
 */
export function wrapRegisteredTool(registeredTool: RegisteredTool, runner: ExtensionRunner): AgentTool {
	const { definition } = registeredTool;
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		execute: async (toolCallId, params, signal, onUpdate) => {
			const ctx = runner.createContext();
			try {
				return await definition.execute(toolCallId, params, signal, onUpdate, ctx);
			} catch (error) {
				if (!isLegacySignatureError(error)) {
					throw error;
				}

				warnLegacySignatureOnce(registeredTool, error);

				try {
					const legacyExecute = definition.execute as unknown as LegacyToolExecute;
					const recovered = await legacyExecute(
						toolCallId,
						params,
						onUpdate as AgentToolUpdateCallback<unknown> | undefined,
						ctx,
						signal,
					);
					return recovered as Awaited<ReturnType<typeof definition.execute>>;
				} catch (legacyError) {
					throw buildLegacyRecoveryFailureError(registeredTool, legacyError);
				}
			}
		},
	};
}

/**
 * Wrap all registered tools into AgentTools.
 * Uses the runner's createContext() for consistent context across tools and event handlers.
 */
export function wrapRegisteredTools(registeredTools: RegisteredTool[], runner: ExtensionRunner): AgentTool[] {
	return registeredTools.map((rt) => wrapRegisteredTool(rt, runner));
}

/**
 * Wrap a tool with extension callbacks for interception.
 * - Emits tool_call event before execution (can block)
 * - Emits tool_result event after execution (can modify result)
 */
export function wrapToolWithExtensions<T>(tool: AgentTool<any, T>, runner: ExtensionRunner): AgentTool<any, T> {
	return {
		...tool,
		execute: async (
			toolCallId: string,
			params: Record<string, unknown>,
			signal?: AbortSignal,
			onUpdate?: AgentToolUpdateCallback<T>,
		) => {
			// Emit tool_call event - extensions can block execution
			if (runner.hasHandlers("tool_call")) {
				try {
					const callResult = (await runner.emitToolCall({
						type: "tool_call",
						toolName: tool.name,
						toolCallId,
						input: params,
					})) as ToolCallEventResult | undefined;

					if (callResult?.block) {
						const reason = callResult.reason || "Tool execution was blocked by an extension";
						throw new Error(reason);
					}
				} catch (err) {
					if (err instanceof Error) {
						throw err;
					}
					throw new Error(`Extension failed, blocking execution: ${String(err)}`);
				}
			}

			// Execute the actual tool
			try {
				const result = await tool.execute(toolCallId, params, signal, onUpdate);

				// Emit tool_result event - extensions can modify the result
				if (runner.hasHandlers("tool_result")) {
					const resultResult = await runner.emitToolResult({
						type: "tool_result",
						toolName: tool.name,
						toolCallId,
						input: params,
						content: result.content,
						details: result.details,
						isError: false,
					});

					if (resultResult) {
						return {
							content: resultResult.content ?? result.content,
							details: (resultResult.details ?? result.details) as T,
						};
					}
				}

				return result;
			} catch (err) {
				// Emit tool_result event for errors
				if (runner.hasHandlers("tool_result")) {
					await runner.emitToolResult({
						type: "tool_result",
						toolName: tool.name,
						toolCallId,
						input: params,
						content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
						details: undefined,
						isError: true,
					});
				}
				throw err;
			}
		},
	};
}

/**
 * Wrap all tools with extension callbacks.
 */
export function wrapToolsWithExtensions<T>(tools: AgentTool<any, T>[], runner: ExtensionRunner): AgentTool<any, T>[] {
	return tools.map((tool) => wrapToolWithExtensions(tool, runner));
}
