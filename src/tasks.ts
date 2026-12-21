import { setTimeout as sleep } from 'node:timers/promises';
import { ChesoApi, ChesoApiError, chesoId, type ChesoFile } from './api';
import { LoginRequired } from './auth';
import { isUpgradeReason, UPGRADE_REASONS, type UpgradeReason } from './upgrade';

type QuestionOption = { label: string; description?: string };
type Question = {
  question: string;
  header?: string;
  options?: QuestionOption[];
  multi_select?: boolean;
};

type Interaction = {
  tool_call_id?: string;
  questions?: Array<Omit<Question, 'options'> & { options?: Array<QuestionOption & { html_preview?: string }> }>;
};

export type UserQuestion = Omit<Question, 'multi_select'> & { id: string; multiSelect?: boolean };
export type UserQuestionAnswer = {
  answers: Array<{ id: string; selected: string[]; custom?: string }>;
};
export type QuestionPreview = { label: string; html: string };
export type QuestionReceipt = { answers: Array<{ label: string; question?: string; values: string[] }> };

type PendingQuestion = {
  key: string;
  questions: Question[];
  previews: QuestionPreview[];
};

type PlanResult = {
  plan_id?: string;
  status: string;
  next_plan_id?: string;
  reason?: string;
  interaction?: Interaction;
  result?: { text?: string; files?: Array<{ file_id?: string; name?: string; path?: string; version?: number; category?: string }> };
};
type WaitResult = {
  task_id: string;
  project_id?: string;
  status: string;
  done: boolean;
  upgrade_reason?: UpgradeReason;
  answer?: string;
  message?: string;
  files?: ChesoFile[];
  interaction?: PendingQuestion;
  repliedQuestion?: string;
};
type StopResult = Pick<WaitResult, 'task_id' | 'status' | 'files'>;
const TERMINAL = new Set(['completed', 'failed', 'terminated', 'rolled_back', ...UPGRADE_REASONS]);
const RECOMMENDATION_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i;
const INVALID_QUESTION_REPLY = 'Cheso 问答收到无效的用户回复。';

/** 沿任务接续链查询结果，返回当前链尾的任务 ID 与状态。 */
type Handoff = (nextId: string, activeId?: string) => void;

async function resultFor(api: ChesoApi, taskId: string, signal?: AbortSignal, onHandoff?: Handoff) {
  const visited = new Set<string>();
  let id = taskId;
  let activeId: string | undefined;
  // 已结束的任务阶段也可能交接给下一阶段，但硬终止会结束本次执行。
  while (!visited.has(id) && visited.size < 30) {
    visited.add(id);
    const result = await api.request<PlanResult>(`/api/v1/plans/${chesoId(id)}/result`, { signal });
    if (result.reason === 'hard_stopped' || result.status === 'hard_stopped') {
      return { id, result: { ...result, status: 'terminated', reason: undefined }, activeId: undefined };
    }
    if (!TERMINAL.has(result.status) && result.status !== 'pending') activeId = id;
    if (!result.next_plan_id) return { id, result, activeId };
    id = chesoId(result.next_plan_id);
    if (!visited.has(id)) onHandoff?.(id, activeId);
  }
  throw new Error('Cheso 任务接续链异常。');
}

/** 从任务快照提取成品文件，兼容缺少分类字段的旧结果。 */
function filesOf(result: PlanResult): ChesoFile[] {
  // 旧版任务的成品文件快照 `result_files` 可能省略 `category` 字段。
  return (result.result?.files ?? []).flatMap(file => file.file_id && (file.category === undefined || file.category === 'result')
    ? [{ file_id: file.file_id, name: file.name || file.path || file.file_id, version: file.version, category: 'result' }]
    : []);
}

/** 校验并提取 Cheso 的题干和可选答案，供 DSH 问答卡使用。 */
function questionsOf(interaction?: Interaction): Question[] {
  const items = interaction?.questions;
  if (!Array.isArray(items) || !items.every(item => typeof item?.question === 'string' && item.question.trim())) return [];
  return items.map(({ question, header, options, multi_select }) => ({
    question,
    ...(typeof header === 'string' && header ? { header } : {}),
    ...(Array.isArray(options) ? {
      options: options.flatMap(option => typeof option?.label === 'string' && option.label.trim()
        ? [{ label: option.label, ...(typeof option.description === 'string' ? { description: option.description } : {}) }]
        : []),
    } : {}),
    ...(multi_select === true ? { multi_select } : {}),
  }));
}

/** 根据任务 ID、工具调用 ID 和题目内容识别同一批提问。 */
function interactionKey(id: string, interaction?: Interaction): string {
  return JSON.stringify([id, interaction?.tool_call_id ?? null, questionsOf(interaction)]);
}

/** 从选项中提取非空的 HTML 预览和对应标签。 */
function questionPreviews(interaction?: Interaction): QuestionPreview[] {
  if (!Array.isArray(interaction?.questions)) return [];
  return interaction.questions.flatMap(question =>
    Array.isArray(question?.options) ? question.options.flatMap(option =>
      typeof option?.label === 'string' && typeof option.html_preview === 'string' && option.html_preview.trim()
        ? [{ label: option.label, html: option.html_preview }] : [],
    ) : [],
  );
}

/** 判断网络异常、超时或服务端响应是否允许重试轮询。 */
function transientPollError(error: unknown): boolean {
  return error instanceof TypeError || error instanceof DOMException && error.name === 'TimeoutError'
    || error instanceof ChesoApiError && !error.upgradeReason && (error.status === 429 || error.status >= 500);
}

/** 停止任务所在的执行链，并短暂确认 Cheso 上报的最终状态。 */
export async function stopTask(api: ChesoApi, taskId: string, previousTaskId?: string, signal?: AbortSignal): Promise<StopResult> {
  const stoppedResult = (id: string, result: PlanResult): StopResult => ({
    task_id: id, status: result.status,
    ...(result.status === 'terminated' ? { files: filesOf(result) } : {}),
  });
  const stopTarget = async (chain: Awaited<ReturnType<typeof resultFor>>) => {
    if (chain.result.status !== 'pending') return chain.id;
    // 交接中的新阶段还未启动。重新查询已知的前序链，跳过已结束的阶段。
    if (chain.activeId) return chain.activeId;
    if (!previousTaskId || previousTaskId === chain.id) return chain.id;
    const previous = await resultFor(api, previousTaskId, signal);
    // 前序链还未发布 next_plan_id 时，保留补充消息提交时记录的执行链。
    return previous.activeId ?? chain.id;
  };
  const { id, result, activeId } = await resultFor(api, taskId, signal);
  if (TERMINAL.has(result.status)) return stoppedResult(id, result);

  const stopId = await stopTarget({ id, result, activeId });
  try {
    await api.request(`/api/v1/plans/${chesoId(stopId)}/terminate`, { body: {}, signal });
  } catch (error) {
    // 查询状态与停止之间，任务可能恰好结束或还在交接。
    if (!(error instanceof ChesoApiError && error.code === 1101)) throw error;
    const latest = await resultFor(api, taskId, signal);
    if (TERMINAL.has(latest.result.status)) return stoppedResult(latest.id, latest.result);
    const nextStopId = await stopTarget(latest);
    if (nextStopId === stopId) {
      if (latest.result.status === 'pending') return stoppedResult(latest.id, latest.result);
      throw error;
    }
    try {
      await api.request(`/api/v1/plans/${chesoId(nextStopId)}/terminate`, { body: {}, signal });
    } catch (retryError) {
      if (!(retryError instanceof ChesoApiError && retryError.code === 1101)) throw retryError;
      const settled = await resultFor(api, taskId, signal);
      if (TERMINAL.has(settled.result.status) || settled.result.status === 'pending') return stoppedResult(settled.id, settled.result);
      throw retryError;
    }
  }

  const deadline = AbortSignal.timeout(10_000);
  const pollSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    while (!pollSignal.aborted) {
      const latest = await resultFor(api, id, pollSignal).catch(error => {
        if (!transientPollError(error)) throw error;
      });
      if (latest && TERMINAL.has(latest.result.status)) return stoppedResult(latest.id, latest.result);
      await sleep(1000, undefined, { signal: pollSignal });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!deadline.aborted && !(error instanceof ChesoApiError || error instanceof LoginRequired)) throw error;
  }
  signal?.throwIfAborted();
  return { task_id: id, status: 'stopping' };
}

/** 轮询当前任务直到结束或出现待答问题。等待超时时返回可继续查询的任务 ID。 */
export async function waitForTask(
  api: ChesoApi, taskId: string, timeoutSec: number, knownProject: string | undefined,
  signal?: AbortSignal, repliedQuestion?: string, onHandoff?: Handoff,
): Promise<WaitResult> {
  // 调用方取消时抛出取消错误。仅本次等待超时时，保留任务 ID 供后续继续等待。
  const timeout = AbortSignal.timeout(Math.floor(timeoutSec * 1000));
  const waitSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let latest: Awaited<ReturnType<typeof resultFor>> | undefined;
  let current = taskId;
  let failures = 0;
  let waitingForUser = false;
  try {
    while (!waitSignal.aborted) {
      let delay = 3000;
      try {
        latest = await resultFor(api, current, waitSignal, (id, activeId) => {
          current = id;
          onHandoff?.(id, activeId);
        });
        current = latest.id;
        failures = 0;
        // 已提交的提问可能短暂留在结果中；等 Cheso 更新后再显示下一批。
        waitingForUser = latest.result.status === 'interact'
          && interactionKey(current, latest.result.interaction) !== repliedQuestion;
        if (latest.result.status !== 'interact') repliedQuestion = undefined;
        if (waitingForUser || TERMINAL.has(latest.result.status)) break;
      } catch (error) {
        // 轮询是只读请求，短暂失败可重试。成功查到结果后重新计算连续失败次数。
        if (!transientPollError(error) || ++failures > 5) throw error;
        if (error instanceof ChesoApiError && error.retryAfter) delay = error.retryAfter * 1000;
      }
      await sleep(delay, undefined, { signal: waitSignal });
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (!timeout.aborted) throw error;
  }
  signal?.throwIfAborted();
  if (!latest || !TERMINAL.has(latest.result.status) && !waitingForUser) {
    return { task_id: current, project_id: knownProject, status: 'running', done: false, repliedQuestion };
  }

  const { result } = latest;
  if (result.status === 'terminated') {
    // 终止时只保留任务快照中的成品，项目目录无法判断文件属于哪次任务。
    return {
      task_id: current, status: result.status, project_id: knownProject, done: true,
      files: filesOf(result), message: result.reason, answer: result.result?.text,
    };
  }
  const projectId = knownProject ?? (await api.request<{ project_id?: string }>(`/api/v1/plans/${chesoId(current)}`, { signal })
    .catch(error => {
      signal?.throwIfAborted();
      if (error instanceof LoginRequired) throw error;
      return { project_id: undefined };
    })).project_id;
  const questions = waitingForUser ? questionsOf(result.interaction) : [];
  const message = waitingForUser ? questions.map(({ question, options }, index) =>
    `${index + 1}. ${question}${options?.length ? `（${options.map(option => option.label).join(' / ')}）` : ''}`).join('\n') : result.reason;
  // 只交付任务快照确认的文件，项目目录可能包含其他任务的成品。
  return {
    task_id: current, status: result.status, done: TERMINAL.has(result.status),
    project_id: projectId, answer: result.result?.text, message, files: filesOf(result),
    // 只接受精确的状态码和失败原因码，其他内容由模型判断。
    upgrade_reason: isUpgradeReason(result.status) ? result.status
      : result.status === 'failed' && isUpgradeReason(result.reason) ? result.reason : undefined,
    ...(waitingForUser ? {
      interaction: { key: interactionKey(current, result.interaction), questions, previews: questionPreviews(result.interaction) },
    } : {}),
  };
}

/** 目前 Cheso 按题干接收答案。同批重复题干需要在 Cheso 内处理。 */
export function hasDuplicateQuestions(questions: Question[]): boolean {
  return new Set(questions.map(question => question.question)).size !== questions.length;
}

/** 将 Cheso 题目转换为 DSH 问答格式，并按顺序分配题目 ID。 */
function userQuestionsFor(questions: Question[]): UserQuestion[] {
  return questions.map(({ multi_select, ...question }, index) => ({
    ...question, id: String(index + 1), multiSelect: multi_select === true,
  }));
}

/** 轮询远端问答状态，发现同一批提问已结束或更换时返回。 */
async function waitForQuestionToClose(api: ChesoApi, taskId: string, key: string, signal: AbortSignal) {
  let failures = 0;
  let delay = 3000;
  for (;;) {
    await sleep(delay, undefined, { signal });
    try {
      const { id, result } = await resultFor(api, taskId, signal);
      if (result.status !== 'interact' || interactionKey(id, result.interaction) !== key) return;
      failures = 0;
      delay = 3000;
    } catch (error) {
      signal.throwIfAborted();
      if (!transientPollError(error) || ++failures > 5) throw error;
      delay = error instanceof ChesoApiError && error.retryAfter ? error.retryAfter * 1000 : 3000;
    }
  }
}

/** 同时等待 DSH 用户操作与远端提问关闭，任一结束后取消另一项等待。 */
export async function askWhileQuestionIsOpen(
  api: ChesoApi, taskId: string, question: PendingQuestion,
  ask: (questions: UserQuestion[], signal: AbortSignal) => Promise<UserQuestionAnswer>,
  signal?: AbortSignal,
) {
  const stop = new AbortController();
  const localSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  localSignal.throwIfAborted();
  try {
    // 回答期限由 Cheso 决定。远端跳过、从其他入口作答或切换题目都会关闭本地问答卡。
    return await Promise.race([
      ask(userQuestionsFor(question.questions), localSignal).catch(() => undefined),
      waitForQuestionToClose(api, taskId, question.key, localSignal).then(() => 'closed' as const),
    ]);
  } finally {
    stop.abort();
  }
}

/** 校验用户的答案或跳过操作，确认题目仍有效后提交并返回答复记录。 */
export async function replyToTask(
  api: ChesoApi, taskId: string, question: PendingQuestion, reply: UserQuestionAnswer, signal?: AbortSignal,
  submissionSignal = signal,
): Promise<QuestionReceipt | 'changed' | 'expired'> {
  signal?.throwIfAborted();
  if (hasDuplicateQuestions(question.questions)) throw new Error('这批提问包含重复题干，请在 Cheso 项目中回答。');
  const questions = userQuestionsFor(question.questions);
  const answers = new Map(reply.answers.map(answer => [answer.id, answer]));
  if (!questions.length || answers.size !== questions.length || reply.answers.length !== questions.length) {
    throw new Error('Cheso 问答需要回答或明确跳过每一题。');
  }
  const reviewed = questions.map(item => {
    const answer = answers.get(item.id);
    if (!answer || !Array.isArray(answer.selected)
      || (!item.multiSelect && (answer.selected.length > 1 || answer.selected.length && answer.custom))
      || (answer.custom !== undefined && (typeof answer.custom !== 'string' || !answer.custom.trim()))) {
      throw new Error(INVALID_QUESTION_REPLY);
    }
    const optionLabels = item.options?.map(option => option.label) ?? [];
    const selected = answer.selected.map(label => {
      if (optionLabels.includes(label)) return label;
      // DSH 可能省略推荐后缀。只有唯一对应时才恢复 Cheso 的原始标签。
      const matches = new Set(optionLabels.filter(option => option.replace(RECOMMENDATION_SUFFIX, '') === label));
      if (matches.size !== 1) throw new Error(INVALID_QUESTION_REPLY);
      const [originalLabel] = matches;
      return originalLabel;
    });
    const values = [...selected, ...(answer.custom ? [answer.custom.trim()] : [])];
    return { question: item.question, label: item.header || item.question, values };
  });
  // DSH 的「跳过」返回空选项；部分跳过时交给 Cheso 处理未回答的题。
  const pairs = reviewed.flatMap(({ question, values }) => values.length ? [[question, values.join(',')]] : []);
  // 用户操作期间，问题可能已在其他客户端回答或切换到下一批。
  const { id, result } = await resultFor(api, taskId, signal);
  if (result.status !== 'interact' || interactionKey(id, result.interaction) !== question.key) return 'changed';
  const skip = pairs.length === 0;
  // 插话可以打断状态查询。答复发出后，保留 Cheso 的确认，避免丢失答复记录。
  signal?.throwIfAborted();
  try {
    await api.request(`/api/v1/plans/${chesoId(id)}/interact`, {
      body: {
        args: {
          ...(result.interaction?.tool_call_id ? { tool_call_id: result.interaction.tool_call_id } : {}),
          ...(!skip ? { answers: Object.fromEntries(pairs) } : {}),
        },
        skip,
      },
      signal: submissionSignal,
    });
  } catch (error) {
    // 问题可能在状态检查后过期，此时继续等待 Cheso 更新任务状态。
    if (!(error instanceof ChesoApiError && error.code === 1101)) throw error;
    return 'expired';
  }
  return { answers: reviewed.map(({ label, question, values }) => ({
    label, ...(question === label ? {} : { question }), values,
  })) };
}
