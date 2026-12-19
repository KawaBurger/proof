// Public read model. Never include prompts for tools, provider credentials,
// DOM handles, local paths, or raw browser traces in evidence.
export type Check = {
  id: string;
  action: string;
  target: string;
  expected: string;
  comparison: 'amount' | 'text' | 'absent';
};
export type Verdict = 'passed' | 'failed' | 'unverified';
// Fixed diagnostic codes only. Never persist provider errors, DOM data or credentials.
export const stepIssues = [
  'target',
  'action_limit',
  'navigation',
  'judgment_invalid',
  'judgment_error',
  'privacy',
  'evidence',
  'budget',
  'timeout',
] as const;
export type StepIssue = (typeof stepIssues)[number];
export type VisualView = 'desktop' | 'mobile' | 'interaction';
export type VisualIssue = {
  view: VisualView;
  kind:
    | 'overflow'
    | 'missing_image'
    | 'blocked_control'
    | 'blank'
    | 'wrong_image'
    | 'clipped'
    | 'design'
    | 'other';
  severity: 'blocking' | 'advice';
  detail: string;
  // Top-left origin, thousandths of the attached screenshot.
  box?: { x: number; y: number; w: number; h: number };
};
export type VisualReport = {
  mode: 'full' | 'basic';
  status: Verdict | 'warning';
  frames: { view: VisualView; screenshot: string }[];
  issues: VisualIssue[];
  needsArtwork?: boolean;
  note: string;
};
export type Step = {
  checkId: string;
  action: string;
  expected: string;
  actual: string;
  status: Verdict;
  atMs: number;
  screenshot: string | null;
  issue?: StepIssue;
  retries?: number;
  // Only the masked checkpoint digests and a short explanation survive the review.
  judgment?: { reason: string; before: string; after: string };
};
export type Attempt = {
  buildId: string;
  digest: string;
  status: Verdict;
  steps: Step[];
  video: string | null;
  durationMs: number;
  note: string;
  visual?: VisualReport;
};
