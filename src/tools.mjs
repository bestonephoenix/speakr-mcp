import { z } from "zod";
import { SpeakrApiError } from "./speakr-client.mjs";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export function buildRecordingUrl(publicUrl, recordingId, startTime) {
  const path = `/recordings/${recordingId}`;
  const base = publicUrl ? `${publicUrl}${path}` : path;
  if (typeof startTime === "number" && Number.isFinite(startTime) && startTime >= 0) {
    return `${base}?t=${Math.floor(startTime)}`;
  }
  return base;
}

export function buildMarkdownLink(title, recordingId, url) {
  const label =
    typeof title === "string" && title.trim()
      ? `${title.trim().replace(/[\[\]]/g, "\\$&")} (#${recordingId})`
      : `Recording #${recordingId}`;
  return `[${label}](${url})`;
}

function withRecordingLink(publicUrl, item, { idKey = "id", titleKey = "title", timeKey = "start_time", fallbackTitle } = {}) {
  if (!item || typeof item !== "object") return item;
  const recordingId = item[idKey] ?? item.recording_id ?? item.id;
  if (recordingId === undefined || recordingId === null) return item;
  const startTime = timeKey ? item[timeKey] : undefined;
  const url = buildRecordingUrl(publicUrl, recordingId, startTime);
  const title = item[titleKey] ?? fallbackTitle;
  return {
    ...item,
    recording_id: recordingId,
    url,
    markdown_link: buildMarkdownLink(title, recordingId, url),
  };
}

export function buildServerInstructions(config) {
  const linkExample = config.publicUrl
    ? `[Title (#42)](${config.publicUrl}/recordings/42)`
    : "[Title (#42)](/recordings/42)";
  const base =
    "Whenever you reference, summarize, or quote a Speakr recording, always include its " +
    `recording ID as a Markdown link using the returned \`url\` or \`markdown_link\` (for example: ${linkExample}, ` +
    "or with `?t=<seconds>` when citing a timestamp).";
  if (!config.publicUrl) {
    return `${base} Note: SPEAKR_PUBLIC_URL is not configured on this server, so links are relative paths.`;
  }
  return base;
}

function okResult(payload) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorResult(err) {
  const message =
    err instanceof SpeakrApiError
      ? err.message
      : `Unexpected error: ${err?.message || String(err)}`;
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function withErrorHandling(toolName, fn, { logger, actor, getOp } = {}) {
  return async (args) => {
    const start = Date.now();
    const op = getOp ? getOp(args) : undefined;
    try {
      const payload = await fn(args);
      if (logger) {
        logger.info("tool.call", {
          tool: toolName,
          op,
          status: "ok",
          ms: Date.now() - start,
          ...actor,
        });
      }
      return okResult(payload);
    } catch (err) {
      if (logger) {
        logger.warn("tool.call", {
          tool: toolName,
          op,
          status: "error",
          code: err instanceof SpeakrApiError ? err.code : "unexpected",
          http: err instanceof SpeakrApiError ? err.status : undefined,
          ms: Date.now() - start,
          ...actor,
        });
      }
      return errorResult(err);
    }
  };
}

/**
 * Register the curated Speakr v2 tools on an McpServer instance bound to a
 * single request's Speakr client (and therefore a single caller's token).
 *
 * Logging intentionally records only *who* invoked *which* tool/operation
 * and the outcome/duration — never recording IDs, queries, questions, or content.
 */
export function registerSpeakrTools(server, client, config, { logger = null, actor = {} } = {}) {
  // 1. find_recordings — unified browse / search / change-feed
  server.registerTool(
    "find_recordings",
    {
      title: "Find recordings",
      description:
        "Browse, search, or check incremental changes for Speakr recordings. " +
        "Pass `query` to search titles, participants, notes, summaries, and transcripts (semantic/keyword auto). " +
        "Pass `cursor` to read the incremental change feed. " +
        "Omit both to list recordings with filters and pagination.",
      inputSchema: {
        query: z
          .string()
          .min(2)
          .max(500)
          .optional()
          .describe("Search query (2-500 chars). When set, routes to Speakr /search."),
        mode: z
          .enum(["auto", "keyword", "semantic"])
          .optional()
          .describe("Search mode when `query` is set (default: auto)."),
        fields: z
          .array(z.enum(["title", "participants", "notes", "summary", "transcript"]))
          .optional()
          .describe("Limit keyword search to specific fields (when `query` is set)."),
        cursor: z
          .string()
          .min(1)
          .optional()
          .describe("Incremental change-feed cursor from a previous `find_recordings` change-feed response."),
        status: z
          .enum(["all", "pending", "processing", "completed", "failed"])
          .optional()
          .describe("Filter by processing status (list mode)."),
        scope: z
          .enum(["own", "shared", "all"])
          .optional()
          .describe("Recording visibility scope (default: own)."),
        tag_id: z.number().int().positive().optional().describe("Filter by tag ID (resolve via get_library_info)."),
        folder_id: z
          .union([z.number().int().positive(), z.literal("none")])
          .optional()
          .describe("Filter by folder ID, or 'none' for unfiled recordings."),
        include_children: z
          .boolean()
          .optional()
          .describe("Include subfolders when filtering search by `folder_id`."),
        recording_ids: z
          .array(z.number().int().positive())
          .optional()
          .describe("Restrict search to specific recording IDs."),
        speaker: z.string().optional().describe("Filter search by speaker name."),
        owner_id: z.number().int().positive().optional().describe("Filter list by owner user ID."),
        date_from: z.string().optional().describe("Start date filter (ISO 8601 date or datetime)."),
        date_to: z.string().optional().describe("End date filter (ISO 8601 date or datetime)."),
        date_field: z
          .enum(["meeting_date", "created_at"])
          .optional()
          .describe("Which date `date_from`/`date_to` apply to."),
        inbox: z.boolean().optional().describe("Filter by inbox flag (list mode)."),
        starred: z.boolean().optional().describe("Filter by highlighted/starred flag (list mode)."),
        archived: z.boolean().optional().describe("Filter by archived flag (list mode)."),
        updated_since: z
          .string()
          .optional()
          .describe("Return only recordings changed after this ISO 8601 timestamp (list mode)."),
        sort_by: z
          .enum(["created_at", "meeting_date", "title", "file_size", "status", "updated_at"])
          .optional()
          .describe("Sort field (list mode, default: created_at)."),
        sort_order: z.enum(["asc", "desc"]).optional().describe("Sort direction (list mode, default: desc)."),
        page: z.number().int().min(1).optional().describe("Page number (default: 1)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe("Results per page (default: 25 list / 20 search / 100 changes; search max 50, list max 100)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withErrorHandling(
      "find_recordings",
      async (args) => {
        if (args.cursor) {
        const res = await client.get("/recordings/changes", {
          query: {
            cursor: args.cursor,
            limit: args.limit !== undefined ? Math.min(args.limit, 500) : 100,
            scope: args.scope || "own",
          },
          context: "find_recordings (changes)",
        });
        return {
          mode: "changes",
          ...res,
          changes: Array.isArray(res.changes)
            ? res.changes.map((c) =>
                c?.type === "upsert" && c.recording
                  ? { ...c, recording: withRecordingLink(config.publicUrl, c.recording) }
                  : c
              )
            : res.changes,
        };
      }

      if (args.query) {
        const res = await client.get("/search", {
          query: {
            q: args.query,
            mode: args.mode || "auto",
            fields: args.fields,
            scope: args.scope || "own",
            recording_ids: args.recording_ids,
            tag_id: args.tag_id,
            folder_id: args.folder_id,
            include_children: args.include_children,
            speaker: args.speaker,
            date_from: args.date_from,
            date_to: args.date_to,
            date_field: args.date_field,
            limit: args.limit !== undefined ? Math.min(args.limit, 50) : 20,
            page: args.page || 1,
          },
          context: "find_recordings (search)",
        });
        return {
          mode: "search",
          ...res,
          results: Array.isArray(res.results)
            ? res.results.map((r) => withRecordingLink(config.publicUrl, r, { idKey: "recording_id" }))
            : res.results,
        };
      }

      const res = await client.get("/recordings", {
        query: {
          page: args.page || 1,
          per_page: args.limit !== undefined ? Math.min(args.limit, 100) : 25,
          status: args.status,
          sort_by: args.sort_by,
          sort_order: args.sort_order,
          date_from: args.date_from,
          date_to: args.date_to,
          date_field: args.date_field,
          tag_id: args.tag_id,
          folder_id: args.folder_id,
          inbox: args.inbox,
          starred: args.starred,
          archived: args.archived,
          scope: args.scope || "own",
          owner_id: args.owner_id,
          updated_since: args.updated_since,
        },
        context: "find_recordings (list)",
      });
        return {
          mode: "list",
          ...res,
          recordings: Array.isArray(res.recordings)
            ? res.recordings.map((r) => withRecordingLink(config.publicUrl, r))
            : res.recordings,
        };
      },
      {
        logger,
        actor,
        getOp: (args) => (args.cursor ? "changes" : args.query ? "search" : "list"),
      }
    )
  );

  // 2. get_recording — metadata, summary, notes, speakers, status, events (no raw transcript flood)
  server.registerTool(
    "get_recording",
    {
      title: "Get recording details",
      description:
        "Fetch a recording's metadata along with selected sections (summary and notes by default). " +
        "Optionally include `speakers`, `status`, `events`, or `external_refs`. " +
        "Deliberately omits the full transcript — use `get_transcript` to read it safely in windows.",
      inputSchema: {
        recording_id: z.number().int().positive().describe("ID of the recording."),
        include: z
          .array(z.enum(["summary", "notes", "speakers", "status", "events", "external_refs"]))
          .optional()
          .describe("Extra sections to include (default: ['summary', 'notes'])."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withErrorHandling(
      "get_recording",
      async ({ recording_id, include }) => {
      const wanted = new Set(include ?? ["summary", "notes"]);
      const detailIncludes = ["summary", "notes"].filter((f) => wanted.has(f));

      const tasks = [
        client.get(`/recordings/${recording_id}`, {
          query: {
            include: detailIncludes.length > 0 ? detailIncludes.join(",") : "none",
            format: "full",
          },
          context: "get_recording",
        }),
      ];

      const fetchSpeakers = wanted.has("speakers");
      const fetchStatus = wanted.has("status");

      if (fetchSpeakers) {
        tasks.push(
          client.get(`/recordings/${recording_id}/speakers`, {
            context: "get_recording (speakers)",
          })
        );
      }
      if (fetchStatus) {
        tasks.push(
          client.get(`/recordings/${recording_id}/status`, {
            context: "get_recording (status)",
          })
        );
      }

      const [detail, ...extras] = await Promise.all(tasks);
      const result = { ...detail };

      // Keep payload tight: omit large lists unless requested, exposing counts instead.
      if (!wanted.has("events") && Array.isArray(result.events)) {
        result.event_count = result.events.length;
        delete result.events;
      }
      if (!wanted.has("external_refs") && Array.isArray(result.external_refs)) {
        result.external_ref_count = result.external_refs.length;
        delete result.external_refs;
      }

        let idx = 0;
        if (fetchSpeakers) result.speakers = extras[idx++];
        if (fetchStatus) result.processing_status = extras[idx++];

        return withRecordingLink(config.publicUrl, result);
      },
      { logger, actor }
    )
  );

  // 3. get_transcript — context-safe, windowed transcript reader
  server.registerTool(
    "get_transcript",
    {
      title: "Get recording transcript",
      description:
        "Read a recording's transcript (or stored translation). " +
        "Defaults to structured `json` segments capped at `max_segments` (default " +
        `${config.defaultTranscriptMaxSegments}) so long meetings don't overflow context. ` +
        "When `has_more` is true, call again with `start` set to the returned `next_start`.",
      inputSchema: {
        recording_id: z.number().int().positive().describe("ID of the recording."),
        format: z
          .enum(["json", "text", "srt", "vtt"])
          .optional()
          .describe("Output format (default: json, which supports time/segment windowing)."),
        start: z
          .number()
          .min(0)
          .optional()
          .describe("Start offset in seconds (format=json only)."),
        end: z
          .number()
          .min(0)
          .optional()
          .describe("End offset in seconds (format=json only)."),
        max_segments: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .describe(
            `Maximum number of segments to return (format=json only, default: ${config.defaultTranscriptMaxSegments}).`
          ),
        translation: z
          .boolean()
          .optional()
          .describe("When true, return the stored translation instead of the original transcript."),
        template_id: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Optional transcript formatting template ID (format=text only)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withErrorHandling(
      "get_transcript",
      async (args) => {
        const format = args.format || "json";
      const query = {
        format,
        translation: args.translation ? "true" : undefined,
      };

      if (format === "json") {
        query.start = args.start;
        query.end = args.end;
        query.max_segments = args.max_segments ?? config.defaultTranscriptMaxSegments;
      } else if (format === "text" && args.template_id !== undefined) {
        query.template_id = args.template_id;
      }

      const res = await client.get(`/recordings/${args.recording_id}/transcript`, {
        query,
        context: "get_transcript",
      });

      const url = buildRecordingUrl(config.publicUrl, args.recording_id, args.start);
      const linkFields = {
        recording_id: args.recording_id,
        url,
        markdown_link: buildMarkdownLink(undefined, args.recording_id, url),
      };

      if (format === "json") {
        return {
          ...linkFields,
          ...res,
          has_more: res.next_start !== undefined && res.next_start !== null,
        };
      }

      if (typeof res.content === "string" && res.content.length > config.maxTranscriptChars) {
        const originalChars = res.content.length;
        return {
          ...linkFields,
          ...res,
          content: res.content.slice(0, config.maxTranscriptChars),
          truncated: true,
          original_chars: originalChars,
          note:
            `Transcript truncated to ${config.maxTranscriptChars} characters. ` +
            `Use format="json" with start/end/max_segments to read the full transcript in windows.`,
        };
      }

        return { ...linkFields, ...res };
      },
      {
        logger,
        actor,
        getOp: (args) => args.format || "json",
      }
    )
  );

  // 4. ask_recordings — cascaded single-recording chat OR cross-recording inquire
  if (config.toolProfile === "qa") {
    server.registerTool(
      "ask_recordings",
      {
        title: "Ask recordings a question",
        description:
          "Ask a question using Speakr's AI assistant (requires the `process` token scope). " +
          "Pass `recording_id` to chat with a single recording (returns sources). " +
          "Omit `recording_id` to query across recordings via Speakr Inquire (requires Inquire mode enabled on Speakr).",
        inputSchema: {
          question: z.string().min(1).max(8000).describe("The question to ask."),
          recording_id: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("If set, ask about this single recording (/chat). Omit for cross-recording /inquire."),
          recording_ids: z
            .array(z.number().int().positive())
            .optional()
            .describe("Limit cross-recording inquire to these recording IDs."),
          tag_ids: z
            .array(z.number().int().positive())
            .optional()
            .describe("Limit cross-recording inquire to these tag IDs."),
          folder_ids: z
            .array(z.number().int().positive())
            .optional()
            .describe("Limit cross-recording inquire to these folder IDs."),
          speakers: z
            .array(z.string().min(1))
            .optional()
            .describe("Limit cross-recording inquire to recordings featuring these speakers."),
          date_from: z.string().optional().describe("Start date filter (cross-recording inquire)."),
          date_to: z.string().optional().describe("End date filter (cross-recording inquire)."),
          scope: z
            .enum(["own", "shared", "all"])
            .optional()
            .describe("Visibility scope for cross-recording inquire (default: own)."),
          mode: z
            .enum(["auto", "rag", "agent"])
            .optional()
            .describe("Inquire mode (cross-recording only, default: auto)."),
          history: z
            .array(
              z.object({
                role: z.enum(["user", "assistant"]),
                content: z.string(),
              })
            )
            .optional()
            .describe("Optional prior conversation turns for follow-up questions."),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      withErrorHandling(
        "ask_recordings",
        async (args) => {
        if (args.recording_id !== undefined) {
          const hasMultiFilters =
            args.recording_ids?.length ||
            args.tag_ids?.length ||
            args.folder_ids?.length ||
            args.speakers?.length ||
            args.date_from ||
            args.date_to;
          if (hasMultiFilters) {
            throw new SpeakrApiError(
              "Do not combine `recording_id` with cross-recording filters (`recording_ids`, `tag_ids`, `folder_ids`, `speakers`, `date_from`, `date_to`).",
              { status: 400, code: "invalid_parameter" }
            );
          }

          const res = await client.post(
            `/recordings/${args.recording_id}/chat`,
            {
              message: args.question,
              conversation_history: args.history ?? [],
              with_sources: true,
            },
            { timeoutMs: client.qaTimeoutMs, context: "ask_recordings (chat)" }
          );
          const recUrl = buildRecordingUrl(config.publicUrl, args.recording_id);
          const sources = Array.isArray(res.sources)
            ? res.sources.map((s) =>
                withRecordingLink(
                  config.publicUrl,
                  { ...s, recording_id: s?.recording_id ?? args.recording_id },
                  { idKey: "recording_id" }
                )
              )
            : res.sources;
          return {
            mode: "recording_chat",
            recording_id: args.recording_id,
            url: recUrl,
            markdown_link: buildMarkdownLink(undefined, args.recording_id, recUrl),
            ...res,
            sources,
          };
        }

        const filters = {};
        if (args.recording_ids?.length) filters.recording_ids = args.recording_ids;
        if (args.tag_ids?.length) filters.tag_ids = args.tag_ids;
        if (args.folder_ids?.length) filters.folder_ids = args.folder_ids;
        if (args.speakers?.length) filters.speakers = args.speakers;
        if (args.date_from) filters.date_from = args.date_from;
        if (args.date_to) filters.date_to = args.date_to;

        const body = {
          question: args.question,
          scope: args.scope || "own",
          mode: args.mode || "auto",
          stream: false,
          history: args.history ?? [],
        };
        if (Object.keys(filters).length > 0) {
          body.filters = filters;
        }

        const res = await client.post("/inquire", body, {
          timeoutMs: client.qaTimeoutMs,
          context: "ask_recordings (inquire)",
        });
          const citations = Array.isArray(res.citations)
            ? res.citations.map((c) => withRecordingLink(config.publicUrl, c, { idKey: "recording_id" }))
            : res.citations;
          return { mode: "inquire", ...res, citations };
        },
        {
          logger,
          actor,
          getOp: (args) => (args.recording_id !== undefined ? "chat" : "inquire"),
        }
      )
    );
  }

  // 5. get_library_info — single read-only lookup for taxonomy, user stats, capabilities, profile
  server.registerTool(
    "get_library_info",
    {
      title: "Get library info",
      description:
        "Look up read-only Speakr metadata to resolve IDs or inspect available features: " +
        "`tags`, `folders`, `speakers`, `stats` (current user only), `capabilities`, or `me`.",
      inputSchema: {
        kind: z
          .enum(["tags", "folders", "speakers", "stats", "capabilities", "me"])
          .describe("Type of read-only metadata to fetch."),
        name: z.string().optional().describe("Optional exact case-insensitive filter (kind='tags')."),
        email: z.string().optional().describe("Optional email filter (kind='speakers')."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    withErrorHandling(
      "get_library_info",
      async ({ kind, name, email }) => {
      switch (kind) {
        case "tags":
          return client.get("/tags", { query: { name }, context: "get_library_info (tags)" });
        case "folders":
          return client.get("/folders", { context: "get_library_info (folders)" });
        case "speakers":
          return client.get("/speakers", { query: { email }, context: "get_library_info (speakers)" });
        case "stats":
          return client.get("/stats", { query: { scope: "user" }, context: "get_library_info (stats)" });
        case "capabilities":
          return client.get("/capabilities", { context: "get_library_info (capabilities)" });
        case "me":
          return client.get("/users/me", { context: "get_library_info (me)" });
        default:
          throw new SpeakrApiError(`Unsupported kind: ${kind}`, { status: 400, code: "invalid_parameter" });
        }
      },
      {
        logger,
        actor,
        getOp: ({ kind }) => kind,
      }
    )
  );
}
