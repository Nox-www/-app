/**
 * src/features/core-study/groupLock.ts
 * --------------------------------------------------------
 * 「分组锁定模式 + 星标生词组」纯状态与运算内核：
 *   - 锁定的是分组成员，而非组内顺序
 *   - 每组独立随机排序；每次组内随机自动进入中文提示、英文遮挡（mask_en）默写态
 *   - 支持手动切换单组显示/遮住英文，且不干扰其他分组
 *   - 开启分组锁定后，在所有常规分组末尾自动生成「★ 星标生词组」（仅引用原词 ID，不复制词条）
 *   - 星标生词组与常规分组共享星标状态，但排序与遮挡状态严格相互独立
 *   - 解除分组锁定时保留当前完整排列顺序，隐藏生词组但保留星标数据
 */

export type GroupRowDisplayMode = 'show_all' | 'mask_zh' | 'mask_en';

export const STARRED_GROUP_ID = '__starred__';
export const HOME_GROUP_LOCK_KEY = 'home_group_lock_v1';

export interface GroupMaskOverride {
  mode: 'mask_en' | 'show_all';
  revealedIds: Record<string, boolean>;
}

export interface LockedWordGroup {
  id: string;
  index: number;
  wordIds: string[];
  maskOverride: GroupMaskOverride | null;
}

export interface StarredGroupState {
  orderedWordIds: string[];
  maskOverride: GroupMaskOverride | null;
  /** 当 maskOverride 为 null（继承全局模式）时，星标组仍保持独立揭开集合，绝不串改原分组遮挡 */
  inheritRevealedIds: Record<string, boolean>;
}

export interface UnitGroupLockState {
  locked: boolean;
  groupSize: number;
  groups: LockedWordGroup[];
  starredGroup: StarredGroupState;
  updatedAt: number;
}

export interface LocalGroupLockStore {
  lastGroupSize: number;
  byUnitKey: Record<string, UnitGroupLockState>;
  updatedAt: number;
}

export function clampGroupSize(raw: number, fallback = 10): number {
  if (!Number.isFinite(raw)) return fallback;
  const n = Math.trunc(raw);
  if (n < 1) return 1;
  if (n > 500) return 500;
  return n;
}

/** Fisher-Yates 洗牌；长度 >= 2 时尽量避免洗出与原序完全一致的结果 */
export function shuffleDistinct<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  if (items.length <= 1) return items.slice();
  const attempt = (): T[] => {
    const copy = items.slice();
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  };
  let best = attempt();
  for (let tries = 0; tries < 4; tries += 1) {
    let same = true;
    for (let i = 0; i < best.length; i += 1) {
      if (best[i] !== items[i]) {
        same = false;
        break;
      }
    }
    if (!same) return best;
    best = attempt();
  }
  // 极端情况下（如固定 rng 返回同序且长度 >= 2）做一次首位交换确保变化
  if (best.length >= 2) {
    let allSame = true;
    for (let i = 0; i < best.length; i += 1) {
      if (best[i] !== items[i]) {
        allSame = false;
        break;
      }
    }
    if (allSame) {
      const swapped = best.slice();
      const first = swapped[0];
      swapped[0] = swapped[1];
      swapped[1] = first;
      return swapped;
    }
  }
  return best;
}

function buildStarredOrder(
  currentListWordIds: readonly string[],
  starredMap: Readonly<Record<string, boolean>>,
  previousOrder?: readonly string[]
): string[] {
  const validStarredSet = new Set<string>();
  for (const wid of currentListWordIds) {
    if (starredMap[wid]) validStarredSet.add(wid);
  }
  const ordered: string[] = [];
  const seen = new Set<string>();
  if (previousOrder) {
    for (const wid of previousOrder) {
      if (validStarredSet.has(wid) && !seen.has(wid)) {
        seen.add(wid);
        ordered.push(wid);
      }
    }
  }
  for (const wid of currentListWordIds) {
    if (validStarredSet.has(wid) && !seen.has(wid)) {
      seen.add(wid);
      ordered.push(wid);
    }
  }
  return ordered;
}

function pruneRevealedMap(
  map: Readonly<Record<string, boolean>> | undefined,
  allowed: ReadonlySet<string>
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!map) return out;
  for (const [k, v] of Object.entries(map)) {
    if (v === true && allowed.has(k)) out[k] = true;
  }
  return out;
}

/** 按当前排列顺序以每 X 词为一组创建锁定分组，并在末尾同步生成星标生词组 */
export function createLockedUnitState(
  wordIds: readonly string[],
  groupSize: number,
  starredMap: Readonly<Record<string, boolean>>,
  previousStarredOrder?: readonly string[],
  now: number = Date.now()
): UnitGroupLockState {
  const size = clampGroupSize(groupSize, 10);
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const wid of wordIds) {
    if (wid && !seen.has(wid)) {
      seen.add(wid);
      deduped.push(wid);
    }
  }

  const groups: LockedWordGroup[] = [];
  for (let i = 0; i < deduped.length; i += size) {
    const idx = groups.length + 1;
    groups.push({
      id: `g${idx}`,
      index: idx,
      wordIds: deduped.slice(i, i + size),
      maskOverride: null,
    });
  }

  return {
    locked: true,
    groupSize: size,
    groups,
    starredGroup: {
      orderedWordIds: buildStarredOrder(deduped, starredMap, previousStarredOrder),
      maskOverride: null,
      inheritRevealedIds: {},
    },
    updatedAt: now,
  };
}

/**
 * 将锁定状态与当前可见词表 & 最新星标集合对齐：
 * - 已标熟移出的词从所属常规组与星标组中移除；
 * - 新增进入列表的词（如同步新增 / 7 天熟词回归）追加到末组或新建组；
 * - 常规组保留各自成员与组内顺序，空组自动清理并重排序号；
 * - 星标生词组实时增删，保持已有的独立随机排序与遮挡状态。
 */
export function reconcileLockedUnitState(
  state: UnitGroupLockState,
  currentWordIds: readonly string[],
  starredMap: Readonly<Record<string, boolean>>
): UnitGroupLockState {
  const validSet = new Set<string>(currentWordIds);
  const assigned = new Set<string>();
  const nextGroups: LockedWordGroup[] = [];

  for (const g of state.groups) {
    const surviving: string[] = [];
    for (const wid of g.wordIds) {
      if (validSet.has(wid) && !assigned.has(wid)) {
        assigned.add(wid);
        surviving.push(wid);
      }
    }
    if (surviving.length === 0) continue;
    const grpSet = new Set(surviving);
    nextGroups.push({
      id: g.id,
      index: nextGroups.length + 1,
      wordIds: surviving,
      maskOverride: g.maskOverride
        ? {
            mode: g.maskOverride.mode,
            revealedIds: pruneRevealedMap(g.maskOverride.revealedIds, grpSet),
          }
        : null,
    });
  }

  const missing: string[] = [];
  for (const wid of currentWordIds) {
    if (!assigned.has(wid)) {
      assigned.add(wid);
      missing.push(wid);
    }
  }
  const size = clampGroupSize(state.groupSize, 10);
  if (missing.length > 0) {
    let idx = 0;
    if (nextGroups.length > 0 && nextGroups[nextGroups.length - 1].wordIds.length < size) {
      const last = nextGroups[nextGroups.length - 1];
      const room = size - last.wordIds.length;
      const take = missing.slice(0, room);
      nextGroups[nextGroups.length - 1] = {
        ...last,
        wordIds: last.wordIds.concat(take),
      };
      idx = take.length;
    }
    while (idx < missing.length) {
      const nextIdx = nextGroups.length + 1;
      const usedIds = new Set(nextGroups.map((g) => g.id));
      let gid = `g${nextIdx}`;
      let suffix = nextIdx;
      while (usedIds.has(gid)) {
        suffix += 1;
        gid = `g${suffix}`;
      }
      nextGroups.push({
        id: gid,
        index: nextIdx,
        wordIds: missing.slice(idx, idx + size),
        maskOverride: null,
      });
      idx += size;
    }
  }

  const flatRegularOrder = nextGroups.flatMap((g) => g.wordIds);
  const nextStarredOrder = buildStarredOrder(
    flatRegularOrder,
    starredMap,
    state.starredGroup.orderedWordIds
  );
  const starredSet = new Set(nextStarredOrder);

  return {
    ...state,
    groupSize: size,
    groups: nextGroups,
    starredGroup: {
      orderedWordIds: nextStarredOrder,
      maskOverride:
        nextStarredOrder.length > 0 && state.starredGroup.maskOverride
          ? {
              mode: state.starredGroup.maskOverride.mode,
              revealedIds: pruneRevealedMap(
                state.starredGroup.maskOverride.revealedIds,
                starredSet
              ),
            }
          : null,
      inheritRevealedIds: pruneRevealedMap(
        state.starredGroup.inheritRevealedIds,
        starredSet
      ),
    },
  };
}

/** 仅打乱指定组（常规组或星标生词组）内部顺序，并自动遮住该组全部英文、保留中文释义 */
export function shuffleWithinGroup(
  state: UnitGroupLockState,
  sectionId: string,
  rng: () => number = Math.random,
  now: number = Date.now()
): UnitGroupLockState {
  if (sectionId === STARRED_GROUP_ID) {
    return {
      ...state,
      starredGroup: {
        ...state.starredGroup,
        orderedWordIds: shuffleDistinct(state.starredGroup.orderedWordIds, rng),
        maskOverride: { mode: 'mask_en', revealedIds: {} },
      },
      updatedAt: now,
    };
  }
  return {
    ...state,
    groups: state.groups.map((g) =>
      g.id === sectionId
        ? {
            ...g,
            wordIds: shuffleDistinct(g.wordIds, rng),
            maskOverride: { mode: 'mask_en', revealedIds: {} },
          }
        : g
    ),
    updatedAt: now,
  };
}

/** 锁定状态下若触发底部全局随机：仅在每个常规组内各自打乱并遮挡英文，绝不跨组变更成员 */
export function shuffleAllGroupsInPlace(
  state: UnitGroupLockState,
  rng: () => number = Math.random,
  now: number = Date.now()
): UnitGroupLockState {
  return {
    ...state,
    groups: state.groups.map((g) => ({
      ...g,
      wordIds: shuffleDistinct(g.wordIds, rng),
      maskOverride: { mode: 'mask_en', revealedIds: {} },
    })),
    updatedAt: now,
  };
}

/** 判断某组当前是否处于有英文被遮挡的状态 */
export function isGroupEnglishCurrentlyMasked(
  maskOverride: GroupMaskOverride | null,
  wordIds: readonly string[],
  globalDisplayMode: GroupRowDisplayMode,
  revealedLookup: Readonly<Record<string, boolean>>
): boolean {
  if (wordIds.length === 0) return false;
  if (maskOverride !== null) {
    if (maskOverride.mode !== 'mask_en') return false;
    return wordIds.some((wid) => !maskOverride.revealedIds[wid]);
  }
  if (globalDisplayMode !== 'mask_en') return false;
  return wordIds.some((wid) => !revealedLookup[wid]);
}

/** 手动切换指定组的英文遮挡/显示（绝不影响其他组） */
export function toggleGroupEnglishMask(
  state: UnitGroupLockState,
  sectionId: string,
  globalDisplayMode: GroupRowDisplayMode,
  globalUnmaskedIds: Readonly<Record<string, boolean>>,
  now: number = Date.now()
): { nextState: UnitGroupLockState; maskedNow: boolean } {
  if (sectionId === STARRED_GROUP_ID) {
    const currentlyMasked = isGroupEnglishCurrentlyMasked(
      state.starredGroup.maskOverride,
      state.starredGroup.orderedWordIds,
      globalDisplayMode,
      state.starredGroup.inheritRevealedIds
    );
    const nextMode: 'mask_en' | 'show_all' = currentlyMasked ? 'show_all' : 'mask_en';
    return {
      maskedNow: nextMode === 'mask_en',
      nextState: {
        ...state,
        starredGroup: {
          ...state.starredGroup,
          maskOverride: { mode: nextMode, revealedIds: {} },
        },
        updatedAt: now,
      },
    };
  }

  let maskedNow = false;
  const nextGroups = state.groups.map((g) => {
    if (g.id !== sectionId) return g;
    const currentlyMasked = isGroupEnglishCurrentlyMasked(
      g.maskOverride,
      g.wordIds,
      globalDisplayMode,
      globalUnmaskedIds
    );
    const nextMode: 'mask_en' | 'show_all' = currentlyMasked ? 'show_all' : 'mask_en';
    maskedNow = nextMode === 'mask_en';
    return {
      ...g,
      maskOverride: { mode: nextMode, revealedIds: {} },
    };
  });

  return {
    maskedNow,
    nextState: {
      ...state,
      groups: nextGroups,
      updatedAt: now,
    },
  };
}

/** 在指定组内揭开单个单词的遮罩（组间互不干扰） */
export function revealWordInSection(
  state: UnitGroupLockState,
  sectionId: string,
  wordId: string,
  now: number = Date.now()
): { nextState: UnitGroupLockState; handledLocally: boolean } {
  if (sectionId === STARRED_GROUP_ID) {
    if (state.starredGroup.maskOverride !== null) {
      return {
        handledLocally: true,
        nextState: {
          ...state,
          starredGroup: {
            ...state.starredGroup,
            maskOverride: {
              ...state.starredGroup.maskOverride,
              revealedIds: {
                ...state.starredGroup.maskOverride.revealedIds,
                [wordId]: true,
              },
            },
          },
          updatedAt: now,
        },
      };
    }
    return {
      handledLocally: true,
      nextState: {
        ...state,
        starredGroup: {
          ...state.starredGroup,
          inheritRevealedIds: {
            ...state.starredGroup.inheritRevealedIds,
            [wordId]: true,
          },
        },
        updatedAt: now,
      },
    };
  }

  const target = state.groups.find((g) => g.id === sectionId);
  if (!target || target.maskOverride === null) {
    return { nextState: state, handledLocally: false };
  }

  return {
    handledLocally: true,
    nextState: {
      ...state,
      groups: state.groups.map((g) =>
        g.id === sectionId && g.maskOverride
          ? {
              ...g,
              maskOverride: {
                ...g.maskOverride,
                revealedIds: { ...g.maskOverride.revealedIds, [wordId]: true },
              },
            }
          : g
      ),
      updatedAt: now,
    },
  };
}

/** 全局切换底部遮罩模式时，清空各组局部覆盖，让全局模式立即生效 */
export function clearAllGroupMaskOverrides(
  state: UnitGroupLockState,
  now: number = Date.now()
): UnitGroupLockState {
  return {
    ...state,
    groups: state.groups.map((g) => ({ ...g, maskOverride: null })),
    starredGroup: {
      ...state.starredGroup,
      maskOverride: null,
      inheritRevealedIds: {},
    },
    updatedAt: now,
  };
}

/** 解析某一行在分组锁定下的展示模式与揭开状态 */
export function resolveSectionRowDisplay(
  state: UnitGroupLockState,
  sectionId: string,
  wordId: string,
  globalDisplayMode: GroupRowDisplayMode,
  globalUnmaskedIds: Readonly<Record<string, boolean>>
): { displayMode: GroupRowDisplayMode; isRevealed: boolean } {
  if (sectionId === STARRED_GROUP_ID) {
    const ov = state.starredGroup.maskOverride;
    if (ov !== null) {
      return {
        displayMode: ov.mode,
        isRevealed: ov.mode === 'show_all' ? true : Boolean(ov.revealedIds[wordId]),
      };
    }
    return {
      displayMode: globalDisplayMode,
      isRevealed:
        globalDisplayMode === 'show_all'
          ? true
          : Boolean(state.starredGroup.inheritRevealedIds[wordId]),
    };
  }

  const group = state.groups.find((g) => g.id === sectionId);
  if (group && group.maskOverride !== null) {
    return {
      displayMode: group.maskOverride.mode,
      isRevealed:
        group.maskOverride.mode === 'show_all'
          ? true
          : Boolean(group.maskOverride.revealedIds[wordId]),
    };
  }
  return {
    displayMode: globalDisplayMode,
    isRevealed:
      globalDisplayMode === 'show_all' ? true : Boolean(globalUnmaskedIds[wordId]),
  };
}

/** 解除分组锁定：保留常规分组的当前排列顺序（绝不重排），隐藏星标生词组但保留星标组顺序记忆 */
export function unlockUnitState(
  state: UnitGroupLockState,
  now: number = Date.now()
): { nextState: UnitGroupLockState; preservedWordOrder: string[] } {
  return {
    preservedWordOrder: state.groups.flatMap((g) => g.wordIds),
    nextState: {
      ...state,
      locked: false,
      updatedAt: now,
    },
  };
}

/** 生成弹窗实时分组预览文案，例如 25 词每 10 词一组 -> "3 组（10 + 10 + 5）" */
export function formatGroupPartitionPreview(
  totalWords: number,
  groupSize: number
): { groupCount: number; sizes: number[]; summary: string } {
  if (totalWords <= 0) return { groupCount: 0, sizes: [], summary: '0 组' };
  const size = clampGroupSize(groupSize, 10);
  const sizes: number[] = [];
  let rem = totalWords;
  while (rem > 0) {
    const take = Math.min(size, rem);
    sizes.push(take);
    rem -= take;
  }
  const detail =
    sizes.length <= 6
      ? sizes.join(' + ')
      : `${sizes.slice(0, 4).join(' + ')} + … + ${sizes[sizes.length - 1]}`;
  return {
    groupCount: sizes.length,
    sizes,
    summary: `${sizes.length} 组（${detail}）`,
  };
}
