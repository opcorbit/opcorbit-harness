import { NextResponse } from 'next/server';
import { ControlRevocationError } from '@/control-plane/epoch-memory';
import {
  apiErrorResponse,
  uniformNotFoundResponse,
  type ApiErrorCode,
} from '@/http';
import {
  PersonalAutomationError,
  type PersonalAutomationRecord,
} from '@/orchestration/personal-automation-d3a';

export function computeAllowedAutomationActions(
  record: PersonalAutomationRecord,
): string[] {
  switch (record.lifecycleStage) {
    case 'draft_saved':
      return ['view_automation', 'update_draft', 'preview_dry_run'];
    case 'dry_run_previewed':
      return [
        'view_automation',
        'update_draft',
        'preview_dry_run',
        'activate_internal_todo_only',
      ];
    case 'activated':
      return ['view_automation', 'pause_automation'];
    case 'paused':
      return ['view_automation', 'update_draft', 'preview_dry_run'];
  }
}

export function mapAutomationErrorToResponse(
  err: unknown,
  requestId: string,
  operationId: string | null,
): NextResponse {
  if (err instanceof ControlRevocationError) {
    return apiErrorResponse({
      status: 409,
      code: 'CONTROL_EPOCH_STALE',
      message: err.message,
      requestId,
      operationId,
    });
  }

  if (err instanceof PersonalAutomationError) {
    if (err.httpStatus === 404) {
      return uniformNotFoundResponse(requestId);
    }

    const apiCode: ApiErrorCode =
      err.httpStatus === 403
        ? 'FORBIDDEN_ACTION'
        : err.httpStatus === 409
          ? 'CONFLICT_PARAMS_OR_INVALIDATED'
          : err.httpStatus === 412
            ? 'PRECONDITION_VERSION_MISMATCH'
            : 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH';

    return apiErrorResponse({
      status: err.httpStatus,
      code: apiCode,
      message: err.message,
      requestId,
      operationId,
      headers: {
        'x-opcorbit-domain-error': err.code,
      },
    });
  }

  return apiErrorResponse({
    status: 422,
    code: 'UNPROCESSABLE_MISSING_EVIDENCE_OR_GRAPH',
    message:
      err instanceof Error
        ? err.message
        : 'Personal automation request failed',
    requestId,
    operationId,
  });
}
