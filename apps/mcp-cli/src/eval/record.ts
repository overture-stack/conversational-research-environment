// One JSONL line per run: what ran, what it did, how it scored, and (with EVAL_TRANSCRIPTS=on) its events.
import { type HostEvent } from '@overture-stack/mcp-host-core';

import { type CaseCategory, type ElicitationPolicy } from './cases.js';
import { type PhrasingPerformance } from './performance.js';
import { type RunScores, type Voiding } from './score.js';
import { type Trajectory } from './trajectory.js';

// 2: scores gained responseType, outcomeParts, forbidden patterns and rejected calls; trajectories gained rejections.
// 3: `performance`, per request: time, tokens and the context split (§ 3.4).
// 4: scores lost `requiredToolsPresent` and `missingTools`; a metadata answer now needs `list_catalogues` by name.
export const RECORD_VERSION = 4;

export type EvalRecord = {
	recordVersion: typeof RECORD_VERSION;
	evalRunId: string;
	caseId: string;
	category: CaseCategory;
	phrasingIndex: number;
	phrasing: string;
	/** From 1; above 1 only when EVAL_REPEATS is (spike R3). */
	repeat: number;
	elicitationPolicy: ElicitationPolicy;
	startedAt: string;
	wallClockMs: number;
	/** The host-core run id, which every event carries. */
	hostRunId?: string;
	/** The case's prior turns, run in the same conversation before the phrasing; scores read only the last turn. */
	priorTurns?: { doneReason?: string; message: string; tools: string[]; total?: number }[];
	/** SHA-256 of the system prompt and tools this run sent, from `McpHost.surface()`. */
	modelSurfaceHash: string;
	/** Set when the host could not be created or the run threw, rather than ending with `done`. */
	error?: string;
	trajectory: Trajectory;
	scores: RunScores | null;
	/** Time, tokens and the context budget, per request and for the phrasing; absent in records before version 3. */
	performance?: PhrasingPerformance;
	events?: HostEvent[];
} & Voiding;
