export interface GroupModalActionOptions {
  readonly isSavingGroup: () => boolean;
  readonly onCreateGroup: (payload: {
    name: string;
    description: string;
    memberBotIds: string[];
    onSuccess?: () => void;
  }) => void;
  readonly onUpdateGroup: (payload: {
    groupId: string;
    name: string;
    description: string;
    memberBotIds: string[];
    onSuccess?: () => void;
  }) => void;
  readonly onDeleteGroup: (payload: {
    groupId: string;
    onSuccess?: () => void;
  }) => void;
  readonly onSuccess: () => void;
}

export function useGroupModalActions(options: GroupModalActionOptions) {
  function handleGroupSubmit(payload: {
    groupId?: string;
    name: string;
    description: string;
    memberBotIds: string[];
  }): void {
    if (options.isSavingGroup()) return;
    if (payload.groupId) {
      options.onUpdateGroup({
        groupId: payload.groupId,
        name: payload.name,
        description: payload.description,
        memberBotIds: payload.memberBotIds,
        onSuccess: options.onSuccess,
      });
    } else {
      options.onCreateGroup({
        name: payload.name,
        description: payload.description,
        memberBotIds: payload.memberBotIds,
        onSuccess: options.onSuccess,
      });
    }
  }

  function handleGroupDelete(groupId: string): void {
    if (options.isSavingGroup()) return;
    options.onDeleteGroup({
      groupId,
      onSuccess: options.onSuccess,
    });
  }

  return {
    handleGroupSubmit,
    handleGroupDelete,
  };
}
