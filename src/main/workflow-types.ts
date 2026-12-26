/** Investigation prompts use a rule revision, not a retryable follow-up grant.
 * Recognize existing journal entries as well as new ones. */
export function isRuleInvestigation(source: string): boolean {
  return /^github\/[^/]+\/[^/]+\/(?:issue|ci)\//.test(source)
}

export type TaskOutcome = 'unknown' | 'working' | 'needs-input' | 'ready' | 'blocked' | 'failed' | 'completed' | 'cancelled'
export type TaskAction = TaskOutcome | 'delete'
export interface TaskArtifact { label: string; kind: 'url' | 'path'; value: string }
export interface TaskValidation { name: string; status: 'passed' | 'failed' | 'not-run'; revision?: string }
export interface TaskReport {
  version?: 1;
  outcome: TaskOutcome; summary: string; question: string; artifacts: TaskArtifact[];
  validation: TaskValidation[]; reportedAt: number
}
/** Host observations only; reporting workers cannot change task ownership or these links. */
export interface TaskContext {
  origin?: 'human' | 'adopted' | 'automation'; comparisonGroup?: string;
  reviewOnly?: true;
  repositoryPath?: string; worktreePath?: string; branch?: string; meetingId?: string; pullUrl?: string
}
export interface WorkflowTask {
  completion?: {kind:'person';at:number}|{kind:'pr-merge';at:number;repository:string;number:number;head:string;base:string};
  resources?: import('./workflow-resources.js').TaskResources;
  id: string; sessionId: string; projectId: string; title: string; request: string; assignmentId: string;
  scopeRevision: number; outcome: TaskOutcome; summary: string; updatedAt: number;
  validation: TaskValidation[]
  awaitingSubmission?: boolean; createdAt?: number; origin?: NonNullable<TaskContext['origin']>; comparisonGroup?: string;
  reviewOnly?: true;
  reviewExtension?: string;
  repositoryPath?: string; worktreePath?: string; branch?: string; pullUrl?: string;
  meetingIds?: string[]; question?: string; artifacts?: TaskArtifact[]; reports?: TaskReport[]
}
