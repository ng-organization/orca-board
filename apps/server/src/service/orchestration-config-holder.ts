import type { LoadedOrchestrationConfig } from "@orca-board/host-runtime";

/** 换了不用重启后台就生效的那几项；其余几段（limits、merge 等）照旧只在启动时读。 */
export type LiveOrchestrationTables = Pick<LoadedOrchestrationConfig, "version" | "roles" | "aiPrograms" | "workflow" | "accountBindings">;

export interface OrchestrationConfigHolder {
  /** 当前生效的那一份；内容没换过就一直是同一个对象。一次操作只取一次，从头用到尾。 */
  current(): LiveOrchestrationTables;
  /** 重新读一次，返回读完以后生效的那份。读不出来或校验没过就用原来的错误 reject，当前配置不动。 */
  reload(): Promise<LiveOrchestrationTables>;
  /** 换成新内容以后通知，此时 current() 已经是新的。返回值用来退订。listener 不许抛错。 */
  subscribe(listener: (next: LiveOrchestrationTables) => void): () => void;
}

export interface OrchestrationConfigHolderOptions {
  readonly initial: LoadedOrchestrationConfig;
  /** 读文件并校验，跟启动时用同一个函数。 */
  readonly load: () => Promise<LoadedOrchestrationConfig>;
}

export function createOrchestrationConfigHolder(options: OrchestrationConfigHolderOptions): OrchestrationConfigHolder {
  let current: LiveOrchestrationTables = options.initial;
  let lastReload: Promise<unknown> = Promise.resolve();
  const listeners = new Set<(next: LiveOrchestrationTables) => void>();

  const loadAndSwapAfter = async (previous: Promise<unknown>): Promise<LiveOrchestrationTables> => {
    // 只等前一次结束；它失败了也照读，错误已经交还给要求它的那个人。
    await Promise.allSettled([previous]);
    const next = await options.load();
    if (next.version === current.version) return current;
    current = next;
    for (const listener of [...listeners]) listener(next);
    return next;
  };

  return {
    current: () => current,
    // 一个一个读：前一次没结束，后一次不开始。这样最后换上的一定是最后读到的内容，不会被早开始、晚读完的那次盖回去。
    reload: () => {
      const reload = loadAndSwapAfter(lastReload);
      lastReload = reload;
      return reload;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
