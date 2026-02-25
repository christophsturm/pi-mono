/**
 * Tool wrappers for extensions.
 */

import type { AgentTool, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { ExtensionRunner } from "./runner.js";
import type { RegisteredTool, ToolCallEventResult } from "./types.js";

const disabledLegacyBashToolsByRunner = new WeakMap<ExtensionRunner, Map<string, string>>();
const LEGACY_BASH_SIGNATURE_ERROR_PATTERNS: RegExp[] = [
	/onupdate is not a function/i,
	/signal\.(add|remove)eventlistener is not a function/i,
	/expected signal[\s\S]*instance of abortsignal/i,
	/value of "this" must be of type abortsignal/i,
];

function getDisabledLegacyBashTools(runner: ExtensionRunner): Map<string, string> {
	const existing = disabledLegacyBashToolsByRunner.get(runner);
	if (existing) {
		return existing;
	}
	const disabledTools = new Map<string, string>();
	disabledLegacyBashToolsByRunner.set(runner, disabledTools);
	return disabledTools;
}

function getToolKey(registeredTool: RegisteredTool): string {
	return `${registeredTool.extensionPath}:${registeredTool.definition.name}`;
}

function isLegacyBashSignatureError(toolName: string, error: unknown): boolean {
	if (toolName !== "bash") {
		return false;
	}
	if (!(error instanceof Error)) {
		return false;
	}
	return LEGACY_BASH_SIGNATURE_ERROR_PATTERNS.some((pattern) => pattern.test(error.message));
}

/**
 * Wrap a RegisteredTool into an AgentTool.
 * Uses the runner's createContext() for consistent context across tools and event handlers.
 */
export function wrapRegisteredTool(
	registeredTool: RegisteredTool,
	runner: ExtensionRunner,
	fallbackBashTool?: AgentTool,
): AgentTool {
	const { definition } = registeredTool;
	const toolKey = getToolKey(registeredTool);
	const disabledLegacyBashTools = getDisabledLegacyBashTools(runner);
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		execute: async (toolCallId, params, signal, onUpdate) => {
			const disabledReason = disabledLegacyBashTools.get(toolKey);
			if (disabledReason) {
				if (definition.name === "bash" && fallbackBashTool) {
					return fallbackBashTool.execute(toolCallId, params, signal, onUpdate);
				}
				throw new Error(
					`Extension tool "${definition.name}" from ${registeredTool.extensionPath} has been disabled for this session. ${disabledReason}`,
				);
			}

			try {
				return await definition.execute(toolCallId, params, signal, onUpdate, runner.createContext());
			} catch (error) {
				if (!isLegacyBashSignatureError(definition.name, error)) {
					throw error;
				}

				const errorMessage = error instanceof Error ? error.message : String(error);
				const compatibilityMessage =
					`Extension tool "${definition.name}" from ${registeredTool.extensionPath} uses legacy execute signature ` +
					`(toolCallId, params, onUpdate, ctx, signal). This tool has been disabled for this session. ` +
					`Please update to execute(toolCallId, params, signal, onUpdate, ctx). Original error: ${errorMessage}`;
				disabledLegacyBashTools.set(toolKey, compatibilityMessage);
				runner.emitError({
					extensionPath: registeredTool.extensionPath,
					event: "tool_execution",
					error: compatibilityMessage,
				});
				if (definition.name === "bash" && fallbackBashTool) {
					return fallbackBashTool.execute(toolCallId, params, signal, onUpdate);
				}
				throw new Error(compatibilityMessage);
			}
		},
	};
}

/**
 * Wrap all registered tools into AgentTools.
 * Uses the runner's createContext() for consistent context across tools and event handlers.
 */
export function wrapRegisteredTools(
	registeredTools: RegisteredTool[],
	runner: ExtensionRunner,
	fallbackBashTool?: AgentTool,
): AgentTool[] {
	return registeredTools.map((rt) =>
		wrapRegisteredTool(rt, runner, rt.definition.name === "bash" ? fallbackBashTool : undefined),
	);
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
