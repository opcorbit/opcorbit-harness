export * from './types';
export { dedupAndClusterIncidents } from './dedup';
export { resolveIncidentClosureConflict } from './closure-conflict';
export {
  IncidentService,
  getIncidentService,
  resetIncidentService,
} from './service';
