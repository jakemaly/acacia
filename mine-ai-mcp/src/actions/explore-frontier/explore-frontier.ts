import { exploreCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import {
  nearestFrontierQuery,
  refreshNearestFrontier,
  snapshotBotStatus,
  type NearestFrontierTarget,
  type SqlBotData,
} from "../../bot-data/index.js";
import {
  advanceGoal,
  createMovements,
  type NavigationResult,
  type NavigationRuntime,
} from "../../navigation/index.js";
import type { FrontierChunk, SessionFrontier } from "../../bot-data/frontier.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import type { RequestExecution, ActionContext } from "../action.js";
import { defineSqlAction, sqlActionSource, type SqlAction } from "../sql-action.js";
import {
  exploreOutcomes,
  parseExploreFrontierRequest,
  EXPLORE_FRONTIER,
  EXPLORE_FRONTIER_DESCRIPTION,
  exploreFrontierInputSchema,
  exploreFrontierResultSchema,
  unitVectorForHeading,
  type ExploreFrontierRequest,
  type ExploreFrontierResult,
  type FortressEvidence,
  type UnitVector,
} from "./contract.js";

const LEG_DISTANCE = 16;
const EXPLORATION_PLACEMENT_PENALTY = 80;
const ARRIVAL_SLACK = 0.5;
const MIN_FORWARD_PROGRESS = 0.5;
const EXPLORE_FRONTIER_QUERIES = [nearestFrontierQuery] as const;
const FORTRESS_BLOCKS = ["nether_bricks", "nether_brick_fence", "nether_brick_stairs"] as const;

interface RecordedExpansion {
  readonly baseline: number;
  readonly chunkKeys: Set<string>;
  furthestBoundary: number;
  expandedChunks: number;
}

export async function exploreFrontier(
  bot: Bot,
  request: ExploreFrontierRequest,
  context: ActionContext,
  frontier: SessionFrontier,
  navigation: Pick<NavigationRuntime, "navigate">,
  botData?: SqlBotData,
): Promise<ExploreFrontierResult> {
  return beginExploreFrontier(bot, request, frontier, navigation, botData)(context);
}

export function beginExploreFrontier(
  bot: Bot,
  request: ExploreFrontierRequest,
  frontier: SessionFrontier,
  navigation: Pick<NavigationRuntime, "navigate">,
  botData?: SqlBotData,
): RequestExecution<ExploreFrontierResult> {
  const start = bot.entity.position.clone();
  const dimension = bot.game.dimension;
  const vector = unitVectorForHeading(request.heading);
  const scoutFortress = request.stopAtFortress && dimension === "the_nether";
  const fortressBlockIds = scoutFortress ? FORTRESS_BLOCKS.flatMap(name => {
    const entry = bot.registry.blocksByName[name];
    return entry ? [entry.id] : [];
  }) : [];
  let recorded: RecordedExpansion | null = null;
  let enteredBiome: { x: number; y: number; z: number } | null = null;
  return async (context) => {
    let fortress: FortressEvidence | null = null;
    context.observeProgress?.(() => ({ baseline: { start: position(start), dimension },
      checkpoint: { phase: "exploring", expandedChunks: recorded?.expandedChunks ?? 0, requested: request.chunks,
        enteredBiome: enteredBiome ? { ...enteredBiome } : null },
      completion: { kind: "current", observed: fortress !== null || (request.biome ? enteredBiome !== null : (recorded?.expandedChunks ?? 0) >= request.chunks),
        owes: scoutFortress ? "Observe loaded fortress evidence or complete the requested exploration."
          : "Observe the requested frontier expansion or enter the requested biome with supported footing." },
    }));
    let unsubscribe = () => {};
    const observedStop = new AbortController();
    let fortressTicks = 0;
    const observeFortress = () => {
      if (!scoutFortress || fortress || bot.game.dimension !== dimension) return;
      const blaze = Object.values(bot.entities).find(entity => entity?.isValid && entity.name === "blaze" && entity.position &&
        [entity.position.x, entity.position.y, entity.position.z].every(Number.isFinite));
      if (blaze) fortress = { kind: "blaze", position: position(blaze.position) };
      else {
        const cell = fortressBlockIds.length ? bot.findBlocks({ matching: fortressBlockIds, maxDistance: 96, count: 1 })[0] : undefined;
        const block = cell ? bot.blockAt(cell) : null;
        const kind = block && FORTRESS_BLOCKS.find(name => name === block.name);
        if (kind && block) fortress = { kind, position: position(block.position) };
      }
      if (fortress) observedStop.abort("Observed loaded Nether fortress evidence.");
    };
    const sampleFortress = () => { if (++fortressTicks % 20 === 0) observeFortress(); };
    const observeBiome = () => {
      if (!request.biome || enteredBiome || bot.game.dimension !== dimension || !bot.entity.onGround) return;
      const feet = bot.entity.position.floored();
      if (!bot.world.getColumnAt(feet)) return;
      if (bot.registry.biomes[bot.world.getBiome(feet)]?.name !== request.biome) return;
      enteredBiome = position(feet);
      observedStop.abort(`Observed ${request.biome} at the grounded bot's feet.`);
    };

    try {
      context.signal?.throwIfAborted();
      if (scoutFortress) {
        observeFortress();
        if (fortress) return settleExploration({ bot, request, vector, dimension, recorded: recorded ?? freshExpansion(0),
          start, enteredBiome, fortress, error: null, botData });
        bot.on("physicsTick", sampleFortress);
      }
      if (request.biome) {
        if (!bot.registry.biomesArray.some((biome) => biome.name === request.biome)) {
          return settleExploration({
            bot,
            request,
            vector,
            dimension,
            recorded: recorded ?? freshExpansion(0),
            start,
            enteredBiome,
            fortress,
            error: exploreOutcomes.unknownBiome(request.biome),
            botData,
          });
        }
        observeBiome();
        if (enteredBiome !== null && bot.game.dimension === dimension) {
          return settleExploration({
            bot,
            request,
            vector,
            dimension,
            recorded: recorded ?? freshExpansion(0),
            start,
            enteredBiome,
            fortress,
            error: null,
            botData,
          });
        }
        bot.on("physicsTick", observeBiome);
      }
      await frontier.idle();
      context.signal?.throwIfAborted();
      if (fortress && bot.game.dimension === dimension) return settleExploration({ bot, request, vector, dimension,
        recorded: recorded ?? freshExpansion(0), start, enteredBiome, fortress, error: null, botData });

      const frontierError = frontier.status().error;
      if (frontierError) {
        return settleExploration({
          bot,
          request,
          vector,
          dimension,
          recorded: recorded ?? freshExpansion(0),
          start,
          enteredBiome,
          fortress,
          error: exploreOutcomes.frontierError(frontierError),
          botData,
        });
      }

      if (bot.game.dimension !== dimension) {
        return settleExploration({
          bot,
          request,
          vector,
          dimension,
          recorded: recorded ?? freshExpansion(0),
          start,
          enteredBiome,
          fortress,
          error: exploreOutcomes.dimensionChanged(dimension, bot.game.dimension),
          botData,
        });
      }

      if (recorded === null) {
        const baseline = frontier.boundary(dimension, vector);
        if (baseline === null) {
          return settleExploration({
            bot,
            request,
            vector,
            dimension,
            recorded: freshExpansion(0),
            start,
            enteredBiome,
            fortress,
            error: exploreOutcomes.emptyFrontier(dimension),
            botData,
          });
        }

        recorded = freshExpansion(baseline);
      }
      const expansion = recorded;
      const currentExpansion = () => {
        expansion.expandedChunks = eligibleExpandedChunks(expansion, start, bot.entity.position, vector);
        return expansion.expandedChunks;
      };
      unsubscribe = frontier.onRecorded((chunk) => rememberRecordedChunk(expansion, chunk, dimension, vector));

      const movements = createMovements(bot, { placementPenalty: EXPLORATION_PLACEMENT_PENALTY });

      let stopError: string | null = null;
      while (enteredBiome === null && fortress === null && currentExpansion() < request.chunks) {
        context.signal?.throwIfAborted();
        const legStart = bot.entity.position.clone();
        let route: NavigationResult;
        try {
          route = await navigation.navigate({
            movements,
            goal: advanceGoal(legStart, vector, LEG_DISTANCE),
            signal: context.signal,
            ...((request.biome || scoutFortress) && { stopSignal: observedStop.signal }),
          });
        } catch (cause) {
          context.signal?.throwIfAborted();
          stopError = exploreOutcomes.executionFailed(cause);
          break;
        }

        await frontier.idle();
        context.signal?.throwIfAborted();
        observeBiome();

        if (bot.game.dimension !== dimension) {
          stopError = exploreOutcomes.dimensionChanged(dimension, bot.game.dimension);
          break;
        }
        if (enteredBiome !== null || fortress !== null || currentExpansion() >= request.chunks) break;

        const currentFrontierError = frontier.status().error;
        if (currentFrontierError) {
          stopError = exploreOutcomes.frontierError(currentFrontierError);
          break;
        }
        const progress = forwardProgress(legStart, bot.entity.position, vector);
        if (route.status === "stopped") {
          stopError = exploreOutcomes.routeStopped(route.reason);
          break;
        }
        if (progress < MIN_FORWARD_PROGRESS) {
          stopError = exploreOutcomes.noForwardProgress(request.heading);
          break;
        }
      }

      return settleExploration({
        bot,
        request,
        vector,
        dimension,
        recorded,
        start,
        enteredBiome,
        fortress,
        error: stopError,
        botData,
      });
    } finally {
      if (recorded && bot.game.dimension === dimension) {
        recorded.expandedChunks = eligibleExpandedChunks(recorded, start, bot.entity.position, vector);
      }
      unsubscribe();
      if (request.biome) bot.off("physicsTick", observeBiome);
      if (scoutFortress) bot.off("physicsTick", sampleFortress);
    }
  };
}

function freshExpansion(baseline: number): RecordedExpansion {
  return { baseline, chunkKeys: new Set(), furthestBoundary: baseline, expandedChunks: 0 };
}

function rememberRecordedChunk(
  expansion: RecordedExpansion,
  chunk: FrontierChunk,
  dimension: string,
  vector: UnitVector,
): void {
  if (chunk.dimension !== dimension) return;
  expansion.chunkKeys.add(`${chunk.dimension}|${chunk.chunkX}|${chunk.chunkZ}`);
  expansion.furthestBoundary = Math.max(expansion.furthestBoundary, chunkProjection(chunk, vector));
}

function chunkProjection(chunk: Pick<FrontierChunk, "chunkX" | "chunkZ">, vector: UnitVector): number {
  return chunk.chunkX * vector.x + chunk.chunkZ * vector.z;
}

function positionProjection(position: Pick<Vec3, "x" | "z">, vector: UnitVector): number {
  return position.x * vector.x + position.z * vector.z;
}

function eligibleExpandedChunks(expansion: RecordedExpansion, start: Vec3, current: Vec3, vector: UnitVector): number {
  const committed = Math.max(0, Math.floor(expansion.furthestBoundary - expansion.baseline + 1e-9));
  const travelled = Math.max(0, forwardProgress(start, current, vector));
  const travelledChunkColumns = Math.floor((travelled + ARRIVAL_SLACK) / LEG_DISTANCE);
  return Math.max(expansion.expandedChunks, Math.min(committed, travelledChunkColumns));
}

function forwardProgress(start: Vec3, end: Vec3, vector: UnitVector): number {
  return positionProjection(end, vector) - positionProjection(start, vector);
}

function position(position: Vec3): { x: number; y: number; z: number } {
  const cell = position.floored();
  return { x: cell.x, y: cell.y, z: cell.z };
}

function bestEffortNearestFrontier(botData: SqlBotData | undefined, bot: Bot): NearestFrontierTarget | null {
  if (!botData) return null;
  try {
    return refreshNearestFrontier(botData, snapshotBotStatus(bot));
  } catch {
    return null;
  }
}

interface SettleInput {
  readonly bot: Bot;
  readonly request: ExploreFrontierRequest;
  readonly vector: UnitVector;
  readonly dimension: string;
  readonly recorded: RecordedExpansion;
  readonly start: Vec3;
  readonly enteredBiome: { x: number; y: number; z: number } | null;
  readonly fortress: FortressEvidence | null;
  readonly error: string | null;
  readonly botData?: SqlBotData;
}

function settleExploration(input: SettleInput): ExploreFrontierResult {
  const expanded =
    input.bot.game.dimension === input.dimension
      ? eligibleExpandedChunks(input.recorded, input.start, input.bot.entity.position, input.vector)
      : input.recorded.expandedChunks;
  const nearestFrontier = bestEffortNearestFrontier(input.botData, input.bot);
  const explored = {
    dimension: input.dimension,
    heading: input.request.heading,
    requestedChunks: input.request.chunks,
    expandedChunks: expanded,
    newChunksRecorded: input.recorded.chunkKeys.size,
    start: position(input.start),
    end: position(input.bot.entity.position),
    nearestFrontier,
    ...(input.fortress && { fortress: input.fortress }),
    ...(input.request.biome !== undefined && {
      biome:
        input.enteredBiome === null
          ? { status: "not_observed" as const, name: input.request.biome }
          : { status: "entered" as const, name: input.request.biome, position: input.enteredBiome },
    }),
  };
  const source = sqlActionSource(EXPLORE_FRONTIER_QUERIES);
  const reached = input.fortress !== null || (input.request.biome ? input.enteredBiome !== null : expanded >= input.request.chunks);
  if (reached && input.error === null) {
    return { status: "succeeded", explored, source };
  }
  const failure =
    input.error ??
    (input.request.biome
      ? exploreOutcomes.biomeNotObserved(input.request.biome, expanded, input.request.chunks)
      : exploreOutcomes.boundaryNotReached(expanded, input.request.chunks));
  return expanded > 0
    ? { status: "partial", error: failure, explored, source }
    : { status: "failed", error: failure, explored, source };
}

export function formatExploreFrontierResult(result: ExploreFrontierResult): string {
  const { explored } = result;
  const nearest = explored.nearestFrontier
    ? `chunk ${explored.nearestFrontier.chunkX},${explored.nearestFrontier.chunkZ} (${explored.nearestFrontier.distanceBlocks} blocks, heading ${explored.nearestFrontier.heading}°)`
    : "None recorded";
  const evidence = [
    `Expanded **${explored.expandedChunks}/${explored.requestedChunks}** requested chunk columns heading **${explored.heading}°** in \`${explored.dimension}\`.`,
    `- New chunks recorded: ${explored.newChunksRecorded}`,
    `- Start: \`${explored.start.x}, ${explored.start.y}, ${explored.start.z}\``,
    `- End: \`${explored.end.x}, ${explored.end.y}, ${explored.end.z}\``,
    `- Nearest frontier: ${nearest}`,
    ...(explored.fortress ? [`- Fortress evidence: \`${explored.fortress.kind}\` at \`${explored.fortress.position.x}, ${explored.fortress.position.y}, ${explored.fortress.position.z}\``] : []),
    ...(explored.biome
      ? [
          explored.biome.status === "entered"
            ? `- Biome entered: \`${explored.biome.name}\` at \`${explored.biome.position.x}, ${explored.biome.position.y}, ${explored.biome.position.z}\` (observed at the grounded bot's feet)`
            : `- Biome not observed at the grounded bot's feet: \`${explored.biome.name}\``,
        ]
      : []),
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}

export function createExploreFrontierAction(
  bot: Bot,
  navigation: NavigationRuntime,
  frontier: SessionFrontier,
  botData?: SqlBotData,
): SqlAction<typeof EXPLORE_FRONTIER, ExploreFrontierRequest, ExploreFrontierResult> {
  return defineSqlAction({
    checkpointSchema: exploreCheckpointSchema,
    name: EXPLORE_FRONTIER,
    description: EXPLORE_FRONTIER_DESCRIPTION,
    inputSchema: exploreFrontierInputSchema,
    resultSchema: exploreFrontierResultSchema,
    queries: EXPLORE_FRONTIER_QUERIES,
    formatResult: formatExploreFrontierResult,
    execution: { kind: "resumable_task", prepare: () => prepareBotForMovement(bot, navigation) },
    annotations: {
      title: EXPLORE_FRONTIER,
      destructiveHint: false,
      openWorldHint: true,
    },
    parse: parseExploreFrontierRequest,
    begin: (request) => beginExploreFrontier(bot, request, frontier, navigation, botData),
  });
}
