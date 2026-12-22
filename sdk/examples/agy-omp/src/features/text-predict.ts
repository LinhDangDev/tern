export interface TextPredictContext {
   lastReply: string;
   lastToolNames: string[];
   lastToolHadError: boolean;
   hasPendingQuestions: boolean;
   hasEditsSinceTest: boolean;
   hasTables: boolean;
}

/**
 * Zero-latency local follow-up suggestion predictor (OMP `text-predict` ghost prompt parity).
 */
export function predictFollowUp(ctx: TextPredictContext): string | undefined {
   if (ctx.hasPendingQuestions) {
      return '/answer';
   }
   if (ctx.lastToolHadError) {
      return 'Inspect and fix the failing errors above';
   }
   if (ctx.hasEditsSinceTest) {
      return 'Run tests and verify the changes';
   }
   if (/\b(?:plan|phase|steps?)\b/i.test(ctx.lastReply) && /\?/.test(ctx.lastReply)) {
      return 'Proceed with the plan';
   }
   if (ctx.hasTables) {
      return '/export html';
   }
   return undefined;
}
