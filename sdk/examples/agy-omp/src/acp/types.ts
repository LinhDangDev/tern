export type JsonRpcId = number | string;

export interface JsonRpcRequest {
   jsonrpc: '2.0';
   id: JsonRpcId;
   method: string;
   params?: unknown;
}

export interface JsonRpcNotification {
   jsonrpc: '2.0';
   method: string;
   params?: unknown;
}

export interface JsonRpcResponse {
   jsonrpc: '2.0';
   id: JsonRpcId;
   result?: unknown;
   error?: { code: number; message: string; data?: unknown };
}

export interface AcpImplementation {
   name: string;
   title?: string | null;
   version?: string;
}

export interface AcpInitializeResult {
   protocolVersion: number;
   agentInfo?: AcpImplementation | null;
   agentCapabilities?: {
      loadSession?: boolean;
      promptCapabilities?: {
         image?: boolean;
         audio?: boolean;
         embeddedContext?: boolean;
      };
      sessionCapabilities?: {
         list?: Record<string, unknown> | null;
         resume?: Record<string, unknown> | null;
         load?: Record<string, unknown> | null;
         close?: Record<string, unknown> | null;
         delete?: Record<string, unknown> | null;
         fork?: Record<string, unknown> | null;
         additionalDirectories?: Record<string, unknown> | null;
      } | null;
      auth?: {
         logout?: Record<string, unknown> | null;
      } | null;
   };
   authMethods?: Array<{
      id: string;
      name: string;
      type?: string;
      description?: string | null;
      args?: string[];
   }>;
}

export interface AcpSessionMode {
   id: string;
   name: string;
   description?: string | null;
}

export interface AcpSessionModeState {
   currentModeId: string;
   availableModes: AcpSessionMode[];
}

export interface AcpLegacyModel {
   modelId: string;
   name: string;
   description?: string | null;
}

export interface AcpLegacyModelState {
   currentModelId: string;
   availableModels: AcpLegacyModel[];
}

export interface AcpConfigSelectOption {
   value: string;
   name: string;
   description?: string | null;
}

export interface AcpConfigSelectGroup {
   group: string;
   name: string;
   options: AcpConfigSelectOption[];
}

export interface AcpConfigOption {
   id: string;
   name: string;
   description?: string | null;
   category?: 'mode' | 'model' | 'model_config' | 'thought_level' | string | null;
   type: 'select' | 'boolean';
   currentValue: string | boolean;
   options?: Array<AcpConfigSelectOption | AcpConfigSelectGroup>;
}

export interface AcpNewSessionResult {
   sessionId: string;
   modes?: AcpSessionModeState | null;
   models?: AcpLegacyModelState | null;
   configOptions?: AcpConfigOption[] | null;
}

export interface AcpSessionInfo {
   sessionId: string;
   cwd: string;
   title?: string | null;
   updatedAt?: string | null;
}

export interface AcpListSessionsResult {
   sessions: AcpSessionInfo[];
   nextCursor?: string | null;
}

export interface AcpContentBlock {
   type: 'text' | 'image' | 'audio' | 'resource_link' | 'resource';
   text?: string;
   uri?: string;
   name?: string;
   mimeType?: string;
   data?: string;
   resource?: { uri: string; text?: string; mimeType?: string };
}

export interface AcpToolCallDiff {
   type: 'diff';
   path: string;
   oldText?: string | null;
   newText: string;
}

export interface AcpToolCallTextContent {
   type: 'content';
   content: AcpContentBlock;
}

export interface AcpToolCallTerminal {
   type: 'terminal';
   terminalId: string;
}

export type AcpToolCallContent = AcpToolCallDiff | AcpToolCallTextContent | AcpToolCallTerminal;

export interface AcpToolCallLocation {
   path: string;
   line?: number | null;
}

export type AcpToolKind =
   | 'read'
   | 'edit'
   | 'delete'
   | 'move'
   | 'search'
   | 'execute'
   | 'think'
   | 'fetch'
   | 'switch_mode'
   | 'other';

export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export interface AcpToolCallData {
   toolCallId: string;
   title?: string | null;
   name?: string | null;
   kind?: AcpToolKind | null;
   status?: AcpToolStatus | null;
   content?: AcpToolCallContent[] | null;
   locations?: AcpToolCallLocation[] | null;
   rawInput?: unknown;
   rawOutput?: unknown;
}

export interface AcpPlanEntry {
   content: string;
   priority: 'high' | 'medium' | 'low';
   status: 'pending' | 'in_progress' | 'completed';
}

export interface AcpAvailableCommand {
   name: string;
   description: string;
   input?: { hint: string } | null;
}

export interface AcpUsageUpdate {
   used: number;
   size: number;
   cost?: { amount: number; currency: string } | null;
}

export type AcpSessionUpdate =
   | { sessionUpdate: 'user_message_chunk'; content: AcpContentBlock; messageId?: string | null }
   | { sessionUpdate: 'agent_message_chunk'; content: AcpContentBlock; messageId?: string | null }
   | { sessionUpdate: 'agent_thought_chunk'; content: AcpContentBlock; messageId?: string | null }
   | ({ sessionUpdate: 'tool_call' } & AcpToolCallData)
   | ({ sessionUpdate: 'tool_call_update' } & AcpToolCallData)
   | { sessionUpdate: 'plan'; entries: AcpPlanEntry[] }
   | { sessionUpdate: 'available_commands_update'; availableCommands: AcpAvailableCommand[] }
   | { sessionUpdate: 'current_mode_update'; currentModeId: string }
   | { sessionUpdate: 'config_option_update'; configOptions: AcpConfigOption[] }
   | { sessionUpdate: 'session_info_update'; title?: string | null; updatedAt?: string | null }
   | ({ sessionUpdate: 'usage_update' } & AcpUsageUpdate)
   | { sessionUpdate: 'notice'; severity: string; title: string; description?: string | null }
   | {
        sessionUpdate: 'compaction_update';
        compactionId: string;
        status: string;
        error?: string | null;
     }
   | { sessionUpdate: 'compaction_summary_chunk'; compactionId: string; content: AcpContentBlock };

export interface AcpPermissionOption {
   optionId: string;
   name: string;
   kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

export interface AcpRequestPermissionParams {
   sessionId: string;
   toolCall: AcpToolCallData;
   options: AcpPermissionOption[];
}

export interface AcpPromptResult {
   stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
}

export function flattenConfigOptions(
   options?: Array<AcpConfigSelectOption | AcpConfigSelectGroup>
): Array<AcpConfigSelectOption & { group?: string }> {
   if (!options) return [];
   const flat: Array<AcpConfigSelectOption & { group?: string }> = [];
   for (const entry of options) {
      if ('options' in entry && Array.isArray(entry.options)) {
         for (const opt of entry.options) {
            flat.push({ ...opt, group: entry.name });
         }
      } else if ('value' in entry) {
         flat.push(entry);
      }
   }
   return flat;
}

export function selectAutoApproveOption(
   options: AcpPermissionOption[]
): AcpPermissionOption | undefined {
   return (
      options.find(o => o.kind === 'allow_once') ??
      options.find(o => o.kind === 'allow_always') ??
      options.find(o => o.kind !== 'reject_once' && o.kind !== 'reject_always')
   );
}
