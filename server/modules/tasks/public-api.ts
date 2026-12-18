// What other modules may use from Tasks. Projects (team removal, owner
// change, the inactive-owner warning, project completion and the confirmed
// cancellation cascade, the project overview progress) and Employees
// (deactivation) call these inside their own transactions or pages; they
// import nothing else from this module.
// None of these functions checks a task permission: the consequences of a
// Projects or Employees action need only that action's permission (C3).
import "server-only";

export { TASK_DB_MESSAGES } from "./constants";
export { taskGuardError, throwTaskGuardError } from "./errors";
export {
  type ConsequenceActor,
  type DeactivationPlan,
  type MemberWork,
  DEACTIVATION_RETRY_MESSAGE,
  REPLACEMENT_INACTIVE_MESSAGE,
  applyDeactivationOwnership,
  applyOwnerChange,
  applyTeamRemoval,
  deactivationCounts,
  endDeactivatedAssignments,
  inactiveOwnerCondition,
  lockDeactivation,
  lockDeactivationEmployees,
  lockMemberWork,
  receivingOwners,
} from "./ownership";
export { lockCurrentTeam } from "./repository";
export {
  PROJECT_CANCEL_CONFIRM_MESSAGE,
  PROJECT_CANCEL_COUNT_CHANGED_MESSAGE,
  PROJECT_CANCEL_GENERIC_MESSAGE,
  PROJECT_CANCEL_STALE_MESSAGE,
  PROJECT_COMPLETE_GENERIC_MESSAGE,
  PROJECT_COMPLETE_OPEN_WORK_MESSAGE,
  type ProjectCancelConfirmation,
  type ProjectWorkViewer,
  assertProjectCompletable,
  cancelProjectOpenWork,
  projectOpenWork,
} from "./lifecycle-service";
