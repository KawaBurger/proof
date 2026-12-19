import { useCallback, useEffect, useRef, useState } from 'react';
import {
  answer,
  buildSample,
  cancel,
  chooseDesign,
  publish,
  restoreVersion,
  runReview,
  unpublish,
  type Frame,
  type DesignChoice,
  containsCredential,
  events,
  generate,
  imageEstimate,
  load,
  preview,
  RequestError,
  type Access,
  type Health,
  type Project,
} from './client.js';
import {
  DesignBoard,
  DesignCompare,
  designFor,
  ImageOptions,
  imagePreferences,
  editImages,
  RunImages,
  screenshotFor,
  type Preferences,
} from './design.js';
import {
  editionState,
  History,
  VersionBar,
  type EditionState,
  type EditionCommand,
  type View,
  type Select,
} from './editions.js';
import { readPick, Reference, submission, type Picked } from './picker.js';
import { draftKey, formatDate, Icon, message, noticeKey, submitWithEnter } from './ui.js';

import {
  Checks,
  ReplayPanel,
  Ticket,
  reportFor,
  jobStatus,
  statusFor,
  title,
  workingReview,
  type Build,
  type Job,
  type Replay,
  type ReviewControls,
  type Watch,
} from './review.js';
const samplePrompt = '构建「周末咖啡摊」固定示例';
const repairPrompt = '修复演练：移除冰美式后，优惠应随之取消';
const noImages = { design: false, assets: false, search: false };

// Reloading a snapshot is safe even if an event was delivered twice. The
// cursor and all messages come from the same repeatable-read transaction.
function useProject(access: Access) {
  const [data, setData] = useState<Project>();
  const [offline, setOffline] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [revision, setRevision] = useState(0);
  const [synced, setSynced] = useState(-1);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let failures = 0;
    async function snapshot() {
      const state = await load(access, signal);
      signal.throwIfAborted();
      setData(state);
      setSynced(revision);
      setLoadError('');
      setOffline(false);
      return state;
    }
    async function connect() {
      try {
        let state = await snapshot();
        if (state.runs.at(-1)?.status !== 'running') return;
        for await (const event of events(access, state.lastSeq, signal)) {
          if (event.seq <= state.lastSeq) continue;
          state = await snapshot();
          failures = 0;
          if (state.runs.at(-1)?.status !== 'running') return;
        }
        // A truncated response may end between two events. Never replay a POST.
        if (!signal.aborted) timer = window.setTimeout(connect, 800);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof RequestError && [400, 403, 404].includes(error.status)) {
          setLoadError(error.message);
          return;
        }
        setOffline(true);
        timer = window.setTimeout(connect, Math.min(1000 * 2 ** failures++, 8000));
      }
    }
    void connect();
    const visible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', refresh);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', refresh);
    };
  }, [access.projectId, revision, refresh]);
  return { data, offline, loadError, refresh, syncing: synced !== revision };
}

function QuestionCard({
  question,
  answer,
  reply,
  locked,
}: {
  question: NonNullable<Job['question']>;
  answer?: string;
  reply?: (value: string) => void;
  locked?: boolean;
}) {
  const active = !!reply;
  return (
    <section className={'question-card' + (active ? ' pending' : '')} aria-label={question.text}>
      <small>
        <Icon name={active ? 'clock' : answer ? 'check' : 'stop'} />
        {active ? '需要你确认' : answer ? '已回复' : '已结束'}
      </small>
      <strong>{question.text}</strong>
      {question.choices.map((choice, index) =>
        reply ? (
          <button key={index} className="answer-choice" disabled={locked} onClick={() => reply(choice)}>
            {choice}
            <Icon name="arrow" />
          </button>
        ) : (
          <span key={index} className={choice === answer ? 'answered-choice' : undefined}>
            {choice}
            {choice === answer && (
              <b>
                <Icon name="check" />
                已选
              </b>
            )}
          </span>
        ),
      )}
      {active && (
        <button
          className="text-action"
          disabled={locked}
          onClick={() => document.getElementById('question-answer')?.focus()}
        >
          {question.choices.length ? '我想自己填写' : '填写你的回答'}
        </button>
      )}
    </section>
  );
}

export function Conversation({
  access,
  data,
  select,
  selected,
  watch,
  replay,
  reply,
  locked,
  openArtwork,
  review,
}: {
  access: Access;
  openArtwork?: () => void;
  review?: ReviewControls;
  data?: Project;
  select: Select;
  selected?: string;
  watch: Watch;
  replay?: Replay;
  reply: (value: string) => void;
  locked: boolean;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastRun = data?.runs.at(-1);
  useEffect(() => {
    follow.current = true;
  }, [lastRun?.id, lastRun?.status]);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !follow.current) return;
    el.scrollTop = el.scrollHeight;
    // Long questions may be taller than the mobile chat viewport.
    const question = el.querySelector('.question-card.pending');
    if (question) {
      const offset = question.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (offset < 0) el.scrollTop += offset - 8;
    }
  }, [data?.lastSeq]);
  const grouped = new Map<string, Project['messages']>();
  for (const item of data?.messages ?? []) {
    if (!grouped.has(item.runId)) grouped.set(item.runId, []);
    grouped.get(item.runId)!.push(item);
  }
  return (
    <div
      className="conversation"
      role="log"
      aria-label="制作对话"
      aria-relevant="additions text"
      ref={scroll}
      onScroll={(e) => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
    >
      {data?.runs.map((run) => {
        const messages = grouped.get(run.id) ?? [];
        const user = messages.find((m) => m.role === 'user');
        const replies = messages.filter((m) => m.id !== user?.id);
        const idx = data.builds.findIndex((b) => b.runId === run.id);
        const build = data.builds[idx];
        const active = run.status === 'running';
        const error = ['interrupted', 'failed'].includes(run.status);
        const pending =
          lastRun?.id === run.id && run.status === 'waiting' && run.design?.status !== 'waiting'
            ? run.question
            : null;
        return (
          <article key={run.id}>
            {user && (
              <p className="request">
                {run.selection && (
                  <small>
                    <Icon name="pick" />
                    <bdi>{run.selection.label}</bdi> ·{' '}
                    {run.selection.replaceImage
                      ? '重绘图片'
                      : run.selection.scope === 'all'
                        ? '全部同类'
                        : '仅此项'}
                  </small>
                )}
                {user.content}
              </p>
            )}
            <div className="author">
              <img src="/press.svg" alt="" />
              <b>Proof</b>
              <small>
                {active || run.status === 'waiting' ? jobStatus(run, build) : formatDate(run.createdAt)}
              </small>
              {active && (
                <span className="working" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              )}
            </div>
            <div className="replies">
              {replies.map((item, i) => {
                if (item.role === 'user')
                  return (
                    <p key={item.id} className="request">
                      {item.content}
                    </p>
                  );
                // Older snapshots only have the live question on the run.
                if (pending && i === replies.length - 1 && item.content === pending.text) return null;
                if (item.question) {
                  const next = replies[i + 1];
                  return (
                    <QuestionCard
                      key={item.id}
                      question={item.question}
                      answer={next?.role === 'user' ? next.content : undefined}
                    />
                  );
                }
                return (
                  <p key={item.id} className={i === replies.length - 1 && error ? 'problem' : undefined}>
                    {item.content}
                  </p>
                );
              })}
            </div>
            <RunImages access={access} run={run} />
            {pending && <QuestionCard question={pending} reply={reply} locked={locked} />}
            {run.checks.length > 0 && <Checks checks={run.checks} active={active && !build} />}
            <Ticket
              access={access}
              openArtwork={openArtwork}
              build={build}
              number={idx}
              run={run}
              selected={selected === build?.id || (!!review && review.build.id === build?.id)}
              select={select}
              watch={watch}
              replay={replay}
              sample={user?.content === samplePrompt}
              review={review}
            />
          </article>
        );
      })}
      {data && !lastRun && <p className="quiet">告诉我想做什么，我会在这里汇报制作进度。</p>}
    </div>
  );
}

function Preview({
  access,
  data,
  editions,
  select,
  pin,
  replay,
  watch,
  back,
  locked,
  canPick,
  pick,
  change,
  review,
}: {
  access: Access;
  data?: Project;
  editions: EditionState;
  select: Select;
  pin: (build: Build) => void;
  replay?: Replay;
  watch: Watch;
  back: () => void;
  locked: boolean;
  canPick: boolean;
  pick: (item?: Picked) => void;
  change: (command: EditionCommand) => void;
  review?: ReviewControls;
}) {
  const [narrow, setNarrow] = useState(false);
  const [reload, setReload] = useState(0);
  const [frame, setFrame] = useState<Frame & { buildId: string }>();
  const [inspecting, setInspecting] = useState(false);
  const [missed, setMissed] = useState(false);
  const [comparing, setComparing] = useState(false);
  const { selected, latest, history, replaced, version, working } = editions;
  const design = data && selected ? designFor(data, selected) : undefined;
  const [error, setError] = useState('');
  const iframe = useRef<HTMLIFrameElement>(null);
  const builds = data?.builds ?? [];
  const last = data?.runs.at(-1);
  const currentRun = review?.run ?? data?.runs.find((r) => r.id === selected?.runId);
  const reviewed = review?.build ?? selected;
  const report = reportFor(currentRun, reviewed);
  const reviewing = data?.runs.find((r) => r.id === replay?.runId);
  const attempt = reviewing?.attempts.find(
    (a) => a.buildId === replay?.buildId && a.digest === replay.digest,
  );
  const watching = !!(replay && reviewing && attempt);
  const tested = builds.find(
    (b) => b.runId === reviewing?.id && b.id === attempt?.buildId && b.digest === attempt?.digest,
  );
  const state = statusFor(currentRun, reviewed);
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    setError('');
    preview(access, selected.id, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setFrame({ buildId: selected.id, ...result });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(message(e));
      });
    return () => controller.abort();
  }, [selected?.id, reload]);
  // Cross-origin clicks never bubble out of the sandbox. A window blur while
  // the frame is active pins the application before a repair can replace it.
  useEffect(() => {
    if (!selected) return;
    let task = 0;
    const check = () => {
      if (iframe.current && document.activeElement === iframe.current) pin(selected);
    };
    const blur = () => {
      check();
      task = requestAnimationFrame(check);
    };
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('blur', blur);
      cancelAnimationFrame(task);
    };
  }, [selected?.id, pin]);
  const url = frame?.buildId === selected?.id ? frame?.url : undefined;
  const active = inspecting && !!url && canPick && !watching;
  const syncMode = useCallback(() => {
    if (url && frame?.channel)
      iframe.current?.contentWindow?.postMessage(
        { type: 'proof:inspect', channel: frame.channel, active },
        '*',
      );
  }, [url, frame?.channel, active]);
  useEffect(syncMode, [syncMode]);
  useEffect(() => {
    setInspecting(false);
    setComparing(false);
  }, [selected?.id, version?.id, reload, watching, canPick]);
  useEffect(() => {
    if (!active || !frame) return;
    const picked = (event: MessageEvent) => {
      const source = iframe.current?.contentWindow ?? null;
      if (
        !source ||
        event.source !== source ||
        event.origin !== 'null' ||
        event.data?.channel !== frame.channel
      )
        return;
      if (event.data.type === 'proof:missed') return setMissed(true);
      if (event.data.type === 'proof:cancel') return setInspecting(false);
      const item = readPick(event, source, frame);
      if (!item) return;
      setInspecting(false);
      pick(item);
    };
    const cancel = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setInspecting(false);
    };
    window.addEventListener('message', picked);
    window.addEventListener('keydown', cancel);
    return () => {
      window.removeEventListener('message', picked);
      window.removeEventListener('keydown', cancel);
    };
  }, [active, frame, pick]);
  function reloadFrame() {
    setInspecting(false);
    pick(undefined);
    setFrame(undefined);
    setReload((v) => v + 1);
  }
  return (
    <section className="preview" aria-label="应用预览" id="preview">
      <div className="trial-pane" hidden={watching}>
        <div className="bar split preview-toolbar">
          <div className="bar-left">
            {selected && data ? <History data={data} editions={editions} select={select} /> : <b>应用预览</b>}
            {selected && !history && <span className="subtle">{state}</span>}
          </div>
          <div className="bar-actions">
            {selected && (
              <button
                className="pick-mode"
                aria-pressed={active}
                disabled={!canPick || !url || !frame?.channel}
                onClick={() => {
                  setMissed(false);
                  setInspecting(!active);
                }}
              >
                <Icon name="pick" />
                {active ? '取消点选' : '点选修改'}
              </button>
            )}
            {report && currentRun && (
              <button className="open-playback" onClick={() => watch(currentRun, report)}>
                <Icon name={report.video ? 'play' : 'receipt'} />
                {report.video ? '验收回放' : '验收记录'}
              </button>
            )}
            <div className="devices">
              <button
                title="自适应宽度"
                aria-label="自适应宽度"
                aria-pressed={!narrow}
                onClick={() => setNarrow(false)}
              >
                <Icon name="monitor" />
              </button>
              <button
                title="手机宽度"
                aria-label="手机宽度"
                aria-pressed={narrow}
                onClick={() => setNarrow(true)}
              >
                <Icon name="phone" />
              </button>
              <button
                title="重载预览"
                aria-label="重载预览"
                disabled={!selected || !!replaced}
                onClick={reloadFrame}
              >
                <Icon name="refresh" />
              </button>
            </div>
          </div>
        </div>
        {data && selected && (
          <VersionBar
            key={version?.id ?? selected.id}
            data={data}
            editions={editions}
            locked={locked}
            change={change}
            compare={design ? () => setComparing(true) : undefined}
          />
        )}
        {design && comparing && (
          <DesignCompare
            access={access}
            picture={design}
            screenshot={screenshotFor(currentRun, reviewed)}
            close={() => setComparing(false)}
          />
        )}
        {active && (
          <div className="pick-tip" role="status">
            {missed ? '请点选具体商品、图片或标题。' : '点选想修改的文字、图片或控件。选中后回到试用模式。'}
          </div>
        )}
        {replaced && latest && (
          <div className="switch-build split">
            <span>新版已就绪，当前操作已保留。</span>
            <button className="ink" onClick={() => select(latest, working)}>
              切到{title(latest, builds.length - 1)}
            </button>
          </div>
        )}
        <div className={narrow ? 'pad narrow' : 'pad'}>
          {url ? (
            <iframe
              ref={iframe}
              src={url}
              onLoad={syncMode}
              title={access.name + '试用稿'}
              sandbox="allow-scripts"
              referrerPolicy="no-referrer"
              onFocus={() => {
                if (selected) pin(selected);
              }}
            />
          ) : (
            <div className="waiting">
              <img className={last?.status === 'running' ? 'printing' : ''} src="/press.svg" alt="" />
              {!error && (
                <p>
                  {selected
                    ? '正在打开试用稿…'
                    : last?.status === 'running'
                      ? '正在制作第一份试用稿…'
                      : last?.status === 'waiting'
                        ? '回复问题后，我会继续制作。'
                        : '制作完成后，就能在这里试用。'}
                </p>
              )}
            </div>
          )}
          {error && (
            <div className="preview-error" role="alert">
              {error}{' '}
              <button className="text-action" onClick={reloadFrame}>
                重试
              </button>
            </div>
          )}
        </div>
      </div>
      {watching && (
        <ReplayPanel
          access={access}
          preview={selected}
          version={review?.build.id === attempt.buildId ? version?.number : tested?.version}
          run={reviewing}
          report={attempt}
          replay={replay}
          watch={watch}
          back={back}
          review={review}
        />
      )}
    </section>
  );
}

function AnswerBox({
  run,
  locked,
  readOnly,
  reply,
  stop,
}: {
  run: Job;
  locked: boolean;
  readOnly: boolean;
  reply: (value: string) => void;
  stop: () => void;
}) {
  const key = draftKey('answer:' + run.id);
  const [value, setValue] = useState(() => sessionStorage.getItem(key) || '');
  const sensitive = containsCredential(value);
  return (
    <>
      <div className="split answer-head">
        <span>等你回复</span>
        <button className="text-action" onClick={stop} disabled={locked}>
          <Icon name="stop" />
          停止制作
        </button>
      </div>
      {sensitive && <p role="alert">回复里可能包含密钥，请先移除。</p>}
      <form
        className="paper-input"
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim() && !sensitive) reply(value.trim());
        }}
      >
        <textarea
          id="question-answer"
          disabled={readOnly}
          aria-label="回复助手的问题"
          placeholder={run.question?.choices.length ? '也可以直接回复…' : '补充一下你的想法…'}
          rows={2}
          maxLength={8000}
          value={value}
          onChange={(e) => {
            const draft = e.target.value;
            setValue(draft);
            if (draft && !containsCredential(draft)) sessionStorage.setItem(key, draft);
            else sessionStorage.removeItem(key);
          }}
          onKeyDown={submitWithEnter}
        />
        <div className="split">
          <small>回复后继续本次制作</small>
          <button
            className="ink send"
            aria-label="发送回复"
            disabled={!value.trim() || locked || readOnly || sensitive}
          >
            <Icon name="send" />
          </button>
        </div>
      </form>
    </>
  );
}

export function Workbench({ access, health }: { access: Access; health?: Health }) {
  const { data, offline, loadError, refresh, syncing } = useProject(access);
  const key = draftKey(access.projectId);
  const [draft, setDraft] = useState(() => sessionStorage.getItem(key) || '');
  const imageKey = draftKey('images:' + access.projectId);
  const [preferences, setPreferences] = useState<Preferences>(() => {
    try {
      const value = JSON.parse(sessionStorage.getItem(imageKey) || '{}');
      return { design: value.design === true, assets: value.assets === true, search: value.search === true };
    } catch {
      return { design: false, assets: false, search: false };
    }
  });
  const [error, setError] = useState(() => sessionStorage.getItem(noticeKey(access.projectId)) || '');
  const [pending, setPending] = useState(false);
  const [view, setView] = useState<View>();
  const [replay, setReplay] = useState<Replay>();
  const [reference, setReference] = useState<Picked>();
  const [art, setArt] = useState<Preferences>(noImages);
  const [artOpen, setArtOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const last = data?.runs.at(-1);
  const editions = editionState(data, view);
  const { latest, selected, version, working, history, editable, label } = editions;
  const running = last?.status === 'running';
  const waiting = last?.status === 'waiting';
  const design =
    (waiting || running) && (last?.design?.status === 'waiting' || last?.design?.status === 'drawing')
      ? last.design
      : undefined;
  const prompt = data?.messages.find((m) => m.runId === last?.id && m.role === 'user')?.content;
  const repair = !!access.repair && (!last || prompt === repairPrompt);
  const sample =
    (prompt === samplePrompt && access.fixture !== false) || (!last && access.fixture && !repair);
  const retry =
    !running && !waiting && !last?.action && last?.status !== 'succeeded' && (prompt || sample || repair);
  const locked = pending || syncing || offline || !data || !!loadError;
  const readOnly = health?.access === 'guest' || health?.access === 'paused';
  const agent = !readOnly && health?.mode === 'agent' && health.ready;
  const secret = containsCredential(draft);
  const canEdit = !locked && !running && !waiting && editable && !!agent;
  const current = !history && selected?.id === data?.workingBuildId ? workingReview(data) : undefined;
  const review: ReviewControls | undefined = current && {
    ...current,
    disabled: !canEdit || !health?.verifier,
    start:
      !readOnly &&
      health?.mode === 'agent' &&
      !data?.messages.some(
        (m) => m.runId === current.run.id && m.role === 'user' && m.content === samplePrompt,
      )
        ? (action) => {
            if (!canEdit || !health.verifier) return;
            if (window.matchMedia('(max-width: 760px)').matches)
              document.querySelector('.chat-head')?.scrollIntoView();
            void submit(async () => {
              await runReview(access, action, current.base.id);
            });
          }
        : undefined,
  };
  const offerArt =
    !running &&
    !waiting &&
    selected &&
    editable &&
    agent &&
    !reference?.replaceImage &&
    (health?.images || health?.pixabay);
  const imageFlags = editImages(health, art, reference?.replaceImage);
  const canSend = !secret && canEdit && !!draft.trim() && (!reference?.replaceImage || health?.images);
  const canRetry = !readOnly && !locked && !history && (sample || (!!agent && (!repair || health?.verifier)));
  useEffect(() => {
    sessionStorage.removeItem(noticeKey(access.projectId));
  }, [access.projectId]);
  useEffect(() => {
    setReference(undefined);
    setArt(noImages);
    setArtOpen(false);
  }, [selected?.id, version?.id]);
  useEffect(() => {
    if (health && !health.images)
      setReference((item) => (item?.replaceImage ? { ...item, replaceImage: false } : item));
  }, [health?.images]);
  function update(value: string) {
    setDraft(value);
    if (value && !containsCredential(value)) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  }
  function focusPreview() {
    if (window.matchMedia('(max-width: 760px)').matches) document.getElementById('preview')?.scrollIntoView();
  }
  const pin = useCallback(
    (build: Build) => {
      setView({ build, versionId: version?.id });
    },
    [version?.id],
  );
  const select: Select = (build, edition) => {
    const target = edition ?? data?.versions.find((v) => v.buildId === build.id && !v.restored);
    setNotice(reference ? '已移除原试用稿的引用。需要指定对象时，请重新点选。' : '');
    setReference(undefined);
    setView(
      build.id === latest?.id && target?.id === working?.id ? undefined : { build, versionId: target?.id },
    );
    setReplay(undefined);
    focusPreview();
  };
  const pick = useCallback((item?: Picked) => {
    setNotice('');
    setReference(item);
    if (item) {
      input.current?.focus();
      input.current?.scrollIntoView({ block: 'nearest' });
    }
  }, []);
  const watch: Watch = (run, attempt, step) => {
    if (!replay && selected) pin(selected);
    setReplay({ runId: run.id, buildId: attempt.buildId, digest: attempt.digest, step: step ?? null });
    focusPreview();
  };
  async function submit(request: () => Promise<void>, reset = true) {
    if (locked) return;
    setNotice('');
    setError('');
    setPending(true);
    try {
      await request();
      if (reset) {
        setView(undefined);
        setReplay(undefined);
        setReference(undefined);
      }
    } catch (e) {
      if (reference && e instanceof RequestError && e.status === 409 && e.message.includes('引用已失效')) {
        setReference(undefined);
        setError('元素引用已失效。请重载预览，再点选要修改的对象。');
      } else setError(message(e));
    } finally {
      // Wait for a fresh snapshot before re-enabling any paid or version action.
      refresh();
      setPending(false);
    }
  }
  function choose(choice: DesignChoice) {
    if (!waiting || !last || !design || design.batch !== choice.batch) return;
    void submit(async () => {
      await chooseDesign(access, last.id, choice);
      sessionStorage.removeItem(draftKey('design:' + choice.batch));
    });
  }
  function change(command: EditionCommand) {
    if (running || waiting) return;
    void submit(async () => {
      if (command.action === 'restore')
        await restoreVersion(access, command.version.id, command.expectedHeadId);
      else if (command.action === 'publish') await publish(access, command.version.id);
      else await unpublish(access);
      setNotice(
        command.action === 'restore'
          ? '已恢复 V' + command.version.number + '，线上内容未改变。'
          : command.action === 'publish'
            ? '已发布 V' + command.version.number + '。可在「管理发布」中复制链接。'
            : '已取消发布，原链接已失效。',
      );
    }, command.action === 'restore');
  }
  function act(action: 'send' | 'retry' | 'stop' | 'answer', value?: string) {
    if (action === 'send' && !canSend) return;
    if (action === 'retry' && (!retry || !canRetry)) return;
    if (action === 'stop' && !running && !waiting) return;
    if (
      action === 'answer' &&
      (readOnly || !waiting || design || !value?.trim() || containsCredential(value))
    )
      return;
    if (action === 'retry' && prompt && last?.selection) {
      update(prompt);
      setError('请重新点选要修改的对象，再发送这条需求。');
      return;
    }
    void submit(async () => {
      if (action === 'stop' && last) await cancel(access, last);
      else if (action === 'answer' && last) await answer(access, last.id, value!.trim());
      else if (action === 'retry' && (repair || sample)) await buildSample(access, repair);
      else {
        const retrying = action === 'retry';
        const baseBuildId = (retrying ? last?.baseBuildId : selected?.id) ?? null;
        const fromVersionId = retrying
          ? data?.versions.find((v) => v.id === last?.baseVersionId && v.buildId === baseBuildId)?.id
          : history
            ? version?.id
            : undefined;
        await generate(access, retrying ? prompt! : draft.trim(), baseBuildId, {
          ...(!baseBuildId && !last && imagePreferences(health, preferences)),
          ...(!retrying && offerArt && imageFlags),
          ...(fromVersionId && { fromVersionId }),
          ...(!retrying && reference && { selection: submission(reference) }),
        });
        sessionStorage.removeItem(imageKey);
        setArt(noImages);
        setArtOpen(false);
        if (!retrying) update('');
      }
      if (waiting && last) sessionStorage.removeItem(draftKey('answer:' + last.id));
      if (design) sessionStorage.removeItem(draftKey('design:' + design.batch));
    });
  }
  const state = data ? jobStatus(last, data.builds.at(-1)) : '正在读取';
  const prior = history && editable && version;
  return (
    <main className="desk">
      <aside>
        <div className="chat-head split">
          <h2>制作对话</h2>
          <span className="state">
            <i className={state !== '验收通过' || offline ? 'off' : ''} />
            {offline ? '重新连接中' : state}
          </span>
        </div>
        <Conversation
          access={access}
          data={data}
          selected={selected?.id}
          select={select}
          watch={watch}
          replay={replay}
          locked={locked || readOnly}
          review={review}
          openArtwork={
            canEdit && offerArt && health?.images
              ? () => {
                  setArtOpen(true);
                  input.current?.focus();
                  input.current?.scrollIntoView({ block: 'nearest' });
                }
              : undefined
          }
          reply={(value) => act('answer', value)}
        />
        <div className="compose">
          {offline && <p role="status">连接已中断，正在恢复进度…</p>}
          {notice && <p role="status">{notice}</p>}
          {(loadError || error) && (
            <p role="alert">
              {loadError || error}{' '}
              <button
                className="text-action"
                onClick={() => {
                  setError('');
                  refresh();
                }}
              >
                刷新
              </button>
            </p>
          )}
          {design ? (
            <div className="split design-status">
              <button
                className="text-action"
                onClick={() => document.getElementById('preview')?.scrollIntoView()}
              >
                <Icon name="camera" />
                查看设计稿
              </button>
              <button className="ink stop" disabled={locked} onClick={() => act('stop')}>
                <Icon name="stop" />
                停止制作
              </button>
            </div>
          ) : waiting && last ? (
            <AnswerBox
              key={last.id}
              run={last}
              locked={locked}
              readOnly={readOnly}
              reply={(value) => act('answer', value)}
              stop={() => act('stop')}
            />
          ) : (
            <>
              {secret && <p role="alert">需求里可能包含密钥，请先移除。</p>}
              {history && latest ? (
                <p className="note">
                  {prior
                    ? '从 V' + prior.number + ' 继续修改，保留其他版本和线上内容。'
                    : '这份旧试用稿仅供查看。'}
                  <button className="text-action" onClick={() => select(latest, working)}>
                    返回最新稿
                  </button>
                </p>
              ) : retry ? (
                <button className="retry" onClick={() => act('retry')} disabled={!canRetry}>
                  <Icon name="refresh" />
                  {sample
                    ? '重新构建示例'
                    : repair
                      ? '重试修复演练'
                      : last?.selection
                        ? '重新填写上次修改'
                        : last?.design
                          ? '跳过选稿，重试制作'
                          : '重试上次请求'}
                </button>
              ) : null}
              <form
                className="paper-input"
                onSubmit={(e) => {
                  e.preventDefault();
                  act('send');
                }}
              >
                {reference && (
                  <Reference
                    item={reference}
                    change={(item) => {
                      if (item?.replaceImage) {
                        setArt(noImages);
                        setArtOpen(false);
                      }
                      setReference(item);
                    }}
                    active={!pending}
                    images={!!health?.images}
                    qwenImageMicro={health?.qwenImageMicro}
                  />
                )}
                <textarea
                  ref={input}
                  aria-label={latest ? '描述你想修改的地方' : '描述你想做的应用'}
                  rows={3}
                  maxLength={8000}
                  placeholder={
                    readOnly
                      ? '当前仅供查看，制作需有效邀请。'
                      : running
                        ? '可以先写下下一步想法…'
                        : reference?.replaceImage
                          ? '描述新图的内容、风格和构图…'
                          : reference
                            ? '想怎么修改选中的对象？'
                            : latest
                              ? '还想改哪里？'
                              : '描述你想做的应用…'
                  }
                  value={draft}
                  disabled={pending || readOnly}
                  onChange={(e) => update(e.target.value)}
                  onKeyDown={submitWithEnter}
                />
                {data && !last && !latest && !sample && !repair && health && (
                  <ImageOptions
                    health={health}
                    value={preferences}
                    disabled={locked}
                    update={(value) => {
                      setPreferences(value);
                      sessionStorage.setItem(imageKey, JSON.stringify(value));
                    }}
                  />
                )}
                {offerArt && health && artOpen && (
                  <div id="edit-art">
                    <ImageOptions health={health} value={art} disabled={locked} update={setArt} editing />
                  </div>
                )}
                <div className="split">
                  <small>
                    {health?.ready && !agent
                      ? '配置模型后即可制作'
                      : running
                        ? '制作中 · 可先写草稿'
                        : !editable
                          ? '旧稿仅供查看'
                          : latest
                            ? '基于' + (history ? '旧版 ' : '最新稿 ') + label
                            : 'Shift + Enter 换行'}
                  </small>
                  {offerArt && (
                    <button
                      type="button"
                      className="art-toggle"
                      aria-label="配图"
                      aria-expanded={artOpen}
                      aria-controls={artOpen ? 'edit-art' : undefined}
                      disabled={locked}
                      onClick={() => setArtOpen(!artOpen)}
                    >
                      <Icon name="camera" />
                      配图
                      {imageFlags.assets
                        ? ' · ' + imageEstimate(health?.qwenImageMicro, 3)
                        : imageFlags.search
                          ? ' · 图库'
                          : ''}
                    </button>
                  )}
                  {running ? (
                    <button type="button" className="ink stop" disabled={locked} onClick={() => act('stop')}>
                      <Icon name="stop" />
                      停止制作
                    </button>
                  ) : (
                    <button
                      className="ink send"
                      aria-label={latest ? '发送修改' : '开始制作'}
                      title={latest ? '发送修改' : '开始制作'}
                      disabled={!canSend}
                    >
                      <Icon name="send" />
                    </button>
                  )}
                </div>
              </form>
            </>
          )}
        </div>
      </aside>
      {design ? (
        <DesignBoard
          key={design.batch}
          access={access}
          design={design}
          qwenImageMicro={health?.qwenImageMicro}
          choose={choose}
          disabled={locked}
          error={error}
        />
      ) : (
        <Preview
          access={access}
          data={data}
          editions={editions}
          select={select}
          pin={pin}
          replay={replay}
          watch={watch}
          back={() => setReplay(undefined)}
          locked={locked || running || waiting}
          canPick={!locked && editable && !running && !waiting}
          pick={pick}
          change={change}
          review={review}
        />
      )}
    </main>
  );
}
