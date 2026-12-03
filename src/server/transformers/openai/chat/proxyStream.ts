import { anthropicMessagesTransformer } from '../../anthropic/messages/index.js';
import { createProxyStreamLifecycle } from '../../shared/protocolLifecycle.js';
import { type DownstreamFormat, type ParsedSseEvent } from '../../shared/normalized.js';
import { createOpenAiChatAggregateState, applyOpenAiChatStreamEvent, finalizeOpenAiChatAggregate } from './aggregator.js';
import {
  buildNormalizedFinalToOpenAiChatChunks,
  normalizeOpenAiChatFinalToNormalized,
} from './responseBridge.js';
import { openAiChatStream } from './streamBridge.js';
import { hasMalformedToolCallArguments } from '../../shared/toolCallAssembler.js';
import {
  createLeakedToolCallStreamFilter,
  hasLeakedToolCallText,
  stripLeakedToolCallMarkup,
  type LeakedToolCall,
} from '../../shared/leakedToolCallText.js';
import { config, resolveProxyStreamIdleTimeoutMs } from '../../../config.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

type StreamReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<unknown>;
  releaseLock(): void;
};

type ChatProxyStreamSessionInput = {
  downstreamFormat: DownstreamFormat;
  modelName: string;
  successfulUpstreamPath: string;
  onParsedPayload?: (payload: unknown) => void;
  /** Frames that could not be parsed as JSON; dropped rather than forwarded. */
  onDroppedFrame?: (eventBlock: ParsedSseEvent) => void;
  writeLines: (lines: string[]) => void;
  writeRaw: (chunk: string) => void;
};

type ResponseSink = {
  end(): void;
};

type ChatProxyStreamResult = {
  status: 'completed' | 'failed';
  errorMessage: string | null;
};

export function createChatProxyStreamSession(input: ChatProxyStreamSessionInput) {
  const downstreamTransformer = input.downstreamFormat === 'claude'
    ? anthropicMessagesTransformer
    : {
      createStreamContext: openAiChatStream.createContext,
      transformStreamEvent: openAiChatStream.normalizeEvent,
      serializeStreamEvent: openAiChatStream.serializeEvent,
      serializeDone: openAiChatStream.serializeDone,
      pullSseEvents: openAiChatStream.pullSseEvents,
    };
  const streamContext = downstreamTransformer.createStreamContext(input.modelName);
  const claudeContext = anthropicMessagesTransformer.createDownstreamContext();
  const chatAggregateState = input.downstreamFormat === 'openai'
    ? createOpenAiChatAggregateState()
    : null;
  let finalized = false;
  let terminalResult: ChatProxyStreamResult = {
    status: 'completed',
    errorMessage: null,
  };
  let terminalNormalizedFinal: ReturnType<typeof normalizeOpenAiChatFinalToNormalized> | null = null;
  let forwardedDownstreamOutput = false;
  const pendingWrites: string[] = [];

  // A relay that swallows the opening tags leaves only residue; the filter keeps that off
  // the wire and hands back a complete block when one is still parseable.
  const leakedToolCallFilter = createLeakedToolCallStreamFilter();
  let sawLeakedToolCallMarkup = false;
  let nextLeakedToolCallIndex = 0;

  const emitRecoveredToolCalls = (calls: LeakedToolCall[]) => {
    if (calls.length <= 0) return;
    const deltas = calls.map((call) => ({
      index: nextLeakedToolCallIndex++,
      id: call.id,
      name: call.name,
      argumentsDelta: call.arguments,
    }));
    const recoveredEvent = {
      toolCallDeltas: deltas,
      finishReason: 'tool_calls',
      choiceEvents: [{ index: 0, toolCallDeltas: deltas, finishReason: 'tool_calls' }],
    } as any;
    if (chatAggregateState) applyOpenAiChatStreamEvent(chatAggregateState, recoveredEvent);
    emitLines(
      downstreamTransformer.serializeStreamEvent(recoveredEvent, streamContext, claudeContext),
      { meaningful: true },
    );
  };

  /**
   * Keep leaked DSML markup out of the downstream delta and turn a parseable block back
   * into a structured call. Returns nothing: the event is mutated in place, which is also
   * what the aggregate and the serializer read.
   */
  const applyLeakedToolCallFilter = (event: unknown) => {
    if (input.downstreamFormat !== 'openai' || !isRecord(event)) return;
    const record = event as Record<string, any>;
    const primary: string = typeof record.contentDelta === 'string'
      ? record.contentDelta
      : (Array.isArray(record.choiceEvents) && typeof record.choiceEvents[0]?.contentDelta === 'string'
        ? record.choiceEvents[0].contentDelta
        : '');
    if (!primary) return;

    if (hasLeakedToolCallText(primary)) sawLeakedToolCallMarkup = true;
    const filtered = leakedToolCallFilter.push(primary);
    const nextText = filtered.text;

    if (typeof record.contentDelta === 'string' && record.contentDelta === primary) {
      record.contentDelta = nextText;
    }
    if (Array.isArray(record.choiceEvents)) {
      record.choiceEvents.forEach((choiceEvent: any, index: number) => {
        if (!isRecord(choiceEvent)) return;
        if (index === 0 && choiceEvent.contentDelta === primary) {
          choiceEvent.contentDelta = nextText;
          return;
        }
        // Only the primary choice goes through the stateful filter; a sibling choice is a
        // separate content channel, so residue there is stripped without recovery.
        if (typeof choiceEvent.contentDelta === 'string') {
          if (hasLeakedToolCallText(choiceEvent.contentDelta)) sawLeakedToolCallMarkup = true;
          choiceEvent.contentDelta = stripLeakedToolCallMarkup(choiceEvent.contentDelta);
        }
      });
    }

    if (filtered.calls.length > 0) emitRecoveredToolCalls(filtered.calls);
  };

  const extractFailureMessage = (payload: unknown, fallback = 'upstream stream failed'): string => {
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const record = payload as Record<string, unknown>;
      if (record.error && typeof record.error === 'object' && !Array.isArray(record.error)) {
        const message = (record.error as Record<string, unknown>).message;
        if (typeof message === 'string' && message.trim()) return message.trim();
      }
      if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
      if (record.response && typeof record.response === 'object' && !Array.isArray(record.response)) {
        const responseError = (record.response as Record<string, unknown>).error;
        if (responseError && typeof responseError === 'object' && !Array.isArray(responseError)) {
          const message = (responseError as Record<string, unknown>).message;
          if (typeof message === 'string' && message.trim()) return message.trim();
        }
      }
    }
    return fallback;
  };

  const markFailed = (payload: unknown, fallbackMessage?: string) => {
    terminalResult = {
      status: 'failed',
      errorMessage: extractFailureMessage(payload, fallbackMessage),
    };
  };

  // Two distinct notions of "output" for OpenAI-format downstreams:
  // - Forwarding (display): everything the model produced — reasoning tokens
  //   included — streams to the client as it arrives, so thinking displays
  //   live. Only pre-output housekeeping lines stay in pendingWrites.
  // - Deliverable output (success gate): assistant content and tool calls.
  //   Reasoning alone is not deliverable — a stream that only produced
  //   thinking and stopped before the final answer is a truncation. The
  //   empty-content gate below still fails it (distinct message) so the
  //   attempt is recorded as a failure and the channel is penalized. Once
  //   reasoning was forwarded the response is committed and the attempt can
  //   no longer silently fail over (upstream [DONE] is not synthesized once
  //   the gate trips, so the client can tell the stream did not end
  //   normally); recovery then belongs to the client's own machinery.
  const hasForwardableChatAggregateOutput = (): boolean => {
    if (input.downstreamFormat !== 'openai' || !chatAggregateState) return false;
    for (const choice of chatAggregateState.choices.values()) {
      if (choice.content.length > 0) return true;
      if (choice.reasoning.length > 0) return true;
      if (choice.toolCalls.some((item) => item.id || item.name || item.arguments)) return true;
    }
    return false;
  };

  const hasForwardableNormalizedFinalOutput = (): boolean => {
    if (!terminalNormalizedFinal) return false;
    const choices = Array.isArray(terminalNormalizedFinal.choices)
      ? terminalNormalizedFinal.choices
      : [];
    if (choices.some((choice) => (
      choice.content.length > 0
      || choice.reasoningContent.length > 0
      || choice.toolCalls.some((toolCall) => toolCall.id || toolCall.name || toolCall.arguments)
    ))) {
      return true;
    }
    if (terminalNormalizedFinal.content.length > 0) return true;
    if (terminalNormalizedFinal.reasoningContent.length > 0) return true;
    return terminalNormalizedFinal.toolCalls.some((toolCall) => toolCall.id || toolCall.name || toolCall.arguments);
  };

  const hasVisibleChatAggregateOutput = (): boolean => {
    if (input.downstreamFormat !== 'openai' || !chatAggregateState) return false;
    for (const choice of chatAggregateState.choices.values()) {
      if (choice.content.length > 0) return true;
      if (choice.toolCalls.some((item) => item.id || item.name || item.arguments)) return true;
    }
    return false;
  };

  const hasReasoningChatOutput = (): boolean => {
    if (chatAggregateState) {
      for (const choice of chatAggregateState.choices.values()) {
        if (choice.reasoning.length > 0) return true;
      }
    }
    if (terminalNormalizedFinal) {
      const choices = Array.isArray(terminalNormalizedFinal.choices)
        ? terminalNormalizedFinal.choices
        : [];
      if (choices.some((choice) => choice.reasoningContent.length > 0)) return true;
      if (terminalNormalizedFinal.reasoningContent.length > 0) return true;
    }
    return false;
  };

  const hasVisibleNormalizedFinalOutput = (): boolean => {
    if (!terminalNormalizedFinal) return false;
    const choices = Array.isArray(terminalNormalizedFinal.choices)
      ? terminalNormalizedFinal.choices
      : [];
    if (choices.some((choice) => (
      choice.content.length > 0
      || choice.toolCalls.some((toolCall) => toolCall.id || toolCall.name || toolCall.arguments)
    ))) {
      return true;
    }
    if (terminalNormalizedFinal.content.length > 0) return true;
    return terminalNormalizedFinal.toolCalls.some((toolCall) => toolCall.id || toolCall.name || toolCall.arguments);
  };

  const flushPendingWrites = () => {
    if (pendingWrites.length <= 0) return;
    input.writeLines([...pendingWrites]);
    pendingWrites.length = 0;
  };

  const emitLines = (lines: string[], options?: { meaningful?: boolean; force?: boolean }) => {
    if (lines.length <= 0) return;
    if (input.downstreamFormat !== 'openai') {
      input.writeLines(lines);
      return;
    }
    if (forwardedDownstreamOutput) {
      input.writeLines(lines);
      return;
    }
    if (options?.force) {
      pendingWrites.length = 0;
      forwardedDownstreamOutput = true;
      input.writeLines(lines);
      return;
    }
    if (options?.meaningful) {
      forwardedDownstreamOutput = true;
      flushPendingWrites();
      input.writeLines(lines);
      return;
    }
    pendingWrites.push(...lines);
  };


  const shouldFailEmptyChatCompletion = (): boolean => {
    if (!config.proxyEmptyContentFailEnabled) return false;
    if (input.downstreamFormat !== 'openai') return false;
    if (terminalResult.status === 'failed') return false;
    if (hasVisibleChatAggregateOutput()) return false;
    if (hasVisibleNormalizedFinalOutput()) return false;
    return true;
  };

  // A damaged relay splits one call into separate slots, each ending as
  // half-JSON: visible but unexecutable, so it must fail like empty content.
  const hasMalformedChatToolCallOutput = (): boolean => {
    if (input.downstreamFormat !== 'openai') return false;
    const values: unknown[] = [];
    if (chatAggregateState) {
      for (const choice of chatAggregateState.choices.values()) {
        for (const toolCall of choice.toolCalls) values.push(toolCall.arguments);
      }
    }
    if (terminalNormalizedFinal) {
      const choices = Array.isArray(terminalNormalizedFinal.choices) ? terminalNormalizedFinal.choices : [];
      for (const choice of choices) {
        for (const toolCall of choice.toolCalls || []) values.push(toolCall.arguments);
      }
      for (const toolCall of terminalNormalizedFinal.toolCalls || []) values.push(toolCall.arguments);
    }
    return hasMalformedToolCallArguments(values);
  };

  const hasLeakedChatToolCallOutput = (): boolean => {
    if (input.downstreamFormat !== 'openai') return false;
    if (!sawLeakedToolCallMarkup) return false;
    // A real call wins: the model sometimes narrates alongside a structured tool_calls
    // entry, and that is not a leak.
    if (chatAggregateState) {
      for (const choice of chatAggregateState.choices.values()) {
        if (choice.toolCalls.some((item) => item.id || item.name || item.arguments)) return false;
      }
    }
    return true;
  };

  const finalize = () => {
    if (finalized) return;
    finalized = true;

    // Residue still held by the filter must never reach the client, and a block that only
    // completed at EOF still has to become a structured call.
    const leakedTail = leakedToolCallFilter.flush();
    if (leakedTail.text) {
      emitRecoveredToolCalls(leakedTail.calls);
      emitLines(
        downstreamTransformer.serializeStreamEvent(
          { contentDelta: leakedTail.text } as any,
          streamContext,
          claudeContext,
        ),
        { meaningful: true },
      );
    } else if (leakedTail.calls.length > 0) {
      emitRecoveredToolCalls(leakedTail.calls);
    }

    if (shouldFailEmptyChatCompletion()) {
      // Reasoning-only + finish_reason=length means the thinking chain ate the
      // whole max_tokens budget: the channel is healthy and the fix is a larger
      // output budget (or a smaller reasoning effort), not a different channel.
      // Keep it distinct from a relay that answers with nothing at all.
      const hitOutputBudget = hasReasoningChatOutput() && [...chatAggregateState?.choices.values() ?? []]
        .some((choice) => choice.finishReason === 'length');
      const message = hitOutputBudget
        ? 'Upstream reasoning exhausted the output budget (finish_reason=length)'
        : (hasReasoningChatOutput()
          ? 'Upstream returned empty content (reasoning only)'
          : 'Upstream returned empty content');
      markFailed({
        error: {
          message,
        },
      }, message);
      // Once reasoning reached the client the response is committed: the
      // attempt cannot fail over anymore. Ending the stream without a terminal
      // frame leaves every OpenAI-compatible SDK with a truncated stream, and
      // the client aborts the whole turn on it (downgrade / exit) — even
      // though the proxy already recorded the failure and cooled the channel.
      // Close the stream normally so the session survives; the failed attempt
      // stays visible in the proxy logs and the channel is still penalized.
      if (forwardedDownstreamOutput) {
        emitLines(downstreamTransformer.serializeDone(streamContext, claudeContext), { force: true });
      }
      return;
    }

    if (config.proxyEmptyContentFailEnabled && hasMalformedChatToolCallOutput()) {
      const message = 'Upstream returned malformed tool call arguments';
      markFailed({
        error: {
          message,
        },
      }, message);
      return;
    }

    if (config.proxyLeakedToolCallFailEnabled && hasLeakedChatToolCallOutput()) {
      // The prose was already delivered, so the attempt cannot fail over anymore: record
      // the failure (the channel is penalized) and close the stream normally so the
      // client's session survives instead of seeing a truncated SSE.
      const message = 'Upstream printed a tool call instead of emitting it';
      markFailed({
        error: {
          message,
        },
      }, message);
      if (forwardedDownstreamOutput) {
        emitLines(downstreamTransformer.serializeDone(streamContext, claudeContext), { force: true });
      }
      return;
    }

    if (input.downstreamFormat === 'openai' && !forwardedDownstreamOutput) {
      forwardedDownstreamOutput = true;
      flushPendingWrites();
    }

    // For native Anthropic streams, EOF without message_stop is not a clean
    // completion. Forward the partial stream as-is instead of fabricating an
    // end_turn/message_stop pair that makes clients think the run finished.
    // Exception: the upstream already reported a stop_reason and the terminal pair is only
    // held back for the trailing usage chunk (OpenAI-compatible relays send usage after
    // finish_reason), so a pending finish still has to be flushed here.
    if (input.downstreamFormat === 'claude' && !claudeContext.doneSent) {
      const hasPendingFinish = typeof (claudeContext as { pendingFinishReason?: unknown }).pendingFinishReason === 'string';
      if (!hasPendingFinish) return;
    }

    if (
      input.downstreamFormat === 'openai'
      && terminalResult.status !== 'failed'
      && chatAggregateState
      && chatAggregateState.choices.size > 0
    ) {
      const needsTerminalFinishChunk = Array.from(chatAggregateState.choices.values())
        .some((choice) => !choice.finishReason);
      if (needsTerminalFinishChunk) {
        const terminalChunk = buildNormalizedFinalToOpenAiChatChunks(
          finalizeOpenAiChatAggregate(chatAggregateState, {
            id: streamContext.id,
            model: streamContext.model,
            created: streamContext.created,
            content: '',
            reasoningContent: '',
            finishReason: 'stop',
            toolCalls: [],
          }),
        ).slice(-1)[0];
        if (terminalChunk) {
          emitLines([`data: ${JSON.stringify(terminalChunk)}\n\n`], { meaningful: true });
        }
      }
    }

    emitLines(downstreamTransformer.serializeDone(streamContext, claudeContext), { meaningful: true });
  };

  const handleEventBlock = async (eventBlock: ParsedSseEvent): Promise<boolean> => {
    if (eventBlock.data === '[DONE]') {
      finalize();
      return true;
    }

    let parsedPayload: unknown = null;
    if (input.downstreamFormat === 'claude') {
      const consumed = anthropicMessagesTransformer.consumeSseEventBlock(
        eventBlock,
        streamContext,
        claudeContext,
        input.modelName,
      );
      parsedPayload = consumed.parsedPayload;
      if (parsedPayload && typeof parsedPayload === 'object') {
        input.onParsedPayload?.(parsedPayload);
      }
      if (consumed.handled) {
        input.writeLines(consumed.lines);
        return consumed.done;
      }
    } else {
      try {
        parsedPayload = JSON.parse(eventBlock.data);
      } catch {
        parsedPayload = null;
      }
      if (parsedPayload && typeof parsedPayload === 'object') {
        input.onParsedPayload?.(parsedPayload);
      }
    }

    if (parsedPayload && typeof parsedPayload === 'object') {
      const payloadType = typeof (parsedPayload as Record<string, unknown>).type === 'string'
        ? String((parsedPayload as Record<string, unknown>).type)
        : '';
      const isFailurePayload = payloadType === 'response.failed' || payloadType === 'error';
      if (isFailurePayload) {
        markFailed(parsedPayload);
      }
      const normalizedEvent = downstreamTransformer.transformStreamEvent(parsedPayload, streamContext, input.modelName);
      applyLeakedToolCallFilter(normalizedEvent);
      if (input.downstreamFormat === 'openai' && chatAggregateState) {
        applyOpenAiChatStreamEvent(chatAggregateState, normalizedEvent);
      }
      emitLines(
        downstreamTransformer.serializeStreamEvent(normalizedEvent, streamContext, claudeContext),
        {
          meaningful: hasForwardableChatAggregateOutput(),
          force: isFailurePayload,
        },
      );
      return input.downstreamFormat === 'claude' && claudeContext.doneSent;
    }

    // Unparseable frame: a keep-alive, a provider-specific non-JSON line, or the tail of a
    // response cut mid-JSON. Forwarding it verbatim hands the client `data: {"id":"x","cho`
    // and it throws; turning it into a text delta injects raw JSON into the answer — the
    // exact "答案里冒出 JSON" symptom when an upstream truncates a stream. Drop it and let
    // finalize() decide the terminal state from what was actually delivered.
    input.onDroppedFrame?.(eventBlock);
    return false;
  };

  return {
    consumeUpstreamFinalPayload(payload: unknown, fallbackText: string, response?: ResponseSink): ChatProxyStreamResult {
      if (payload && typeof payload === 'object') {
        input.onParsedPayload?.(payload);
      }
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const payloadType = typeof (payload as Record<string, unknown>).type === 'string'
          ? String((payload as Record<string, unknown>).type)
          : '';
        if (payloadType === 'response.failed' || payloadType === 'error') {
          markFailed(payload);
        }
      }
      if (input.downstreamFormat === 'openai') {
        const normalizedFinal = normalizeOpenAiChatFinalToNormalized(payload, input.modelName, fallbackText);
        terminalNormalizedFinal = normalizedFinal;
        streamContext.id = normalizedFinal.id;
        streamContext.model = normalizedFinal.model;
        streamContext.created = normalizedFinal.created;
        emitLines(
          buildNormalizedFinalToOpenAiChatChunks(normalizedFinal)
            .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`),
          { meaningful: hasForwardableNormalizedFinalOutput() },
        );
      } else {
        emitLines(
          anthropicMessagesTransformer.serializeUpstreamFinalAsStream(
            payload,
            input.modelName,
            fallbackText,
            streamContext,
            claudeContext,
          ),
          { meaningful: true },
        );
      }
      finalize();
      response?.end();
      return terminalResult;
    },
    async run(reader: StreamReader | null | undefined, response: ResponseSink): Promise<ChatProxyStreamResult> {
      const lifecycle = createProxyStreamLifecycle<ParsedSseEvent>({
        reader,
        response,
        pullEvents: (buffer) => downstreamTransformer.pullSseEvents(buffer),
        handleEvent: handleEventBlock,
        onEof: finalize,
        idleTimeoutMs: resolveProxyStreamIdleTimeoutMs(),
        onFirstByteTimeout: (elapsedMs) => {
          // Nothing in the per-site first-byte estimator reaches this read loop, so the
          // configured ceiling is the only bound: surface it when it fires, otherwise an
          // upstream that opens a stream and goes quiet looks like a clean early EOF.
          console.warn(`[proxy-stream/chat] no first byte within ${elapsedMs}ms for model ${input.modelName ?? 'unknown'}`);
        },
      });
      await lifecycle.run();
      return terminalResult;
    },
  };
}
