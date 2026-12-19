import { takeInvitation, redeem } from './invite.js';
import { Showcase, WorkshopDemos } from './showcase.js';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  buildSample,
  containsCredential,
  create,
  generate,
  load,
  savedProjects,
  type Access,
  type Health,
  type Project,
} from './client.js';
import { draftKey, formatDate, Icon, message, noticeKey, Star, submitWithEnter } from './ui.js';
import { Workbench } from './workbench.js';
import { jobStatus } from './review.js';
import {
  chosenPicture,
  designFor,
  imagePreferences,
  ImageOptions,
  ProofImage,
  screenshotFor,
  type Preferences,
} from './design.js';
import { editionState } from './editions.js';
import './studio.css';
import './review.css';
import './editions.css';

const ideas = [
  ['board', '任务看板', '做一个三栏任务看板，能新增任务、切换状态，顶部统计本周完成了多少项。'],
  ['bill', '旅行记账', '做一个旅行记账本，支持按餐饮、交通、住宿分类记账，显示每天的开销和旅行总支出。'],
  [
    'cup',
    '咖啡点单',
    '做一个周末咖啡摊点单页。燕麦拿铁 26 元，冰美式 24 元，抹茶拿铁 28 元。支持加减数量，满 50 减 5，显示原价、优惠和应付金额。',
  ],
] as const;

function titleFor(prompt: string) {
  const name =
    prompt
      .replace(/^(?:请)?(?:帮我|给我)?(?:做|制作|创建|生成|设计|开发|搭建)(?:一个|一款|一套|个)?/u, '')
      .split(/[，。,！!?？\n]/u)[0]
      .trim() || prompt;
  const chars = Array.from(name);
  return chars.length > 20 ? chars.slice(0, 20).join('') + '…' : name;
}

function Home({ health }: { health?: Health }) {
  const [draft, setDraft] = useState(() => sessionStorage.getItem(draftKey('new')) || '');
  const [preferences, setPreferences] = useState<Preferences>({ design: true, assets: false, search: false });
  const [creating, setCreating] = useState<'sample' | 'repair' | 'project'>();
  const [error, setError] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const restricted = health?.access === 'guest' || health?.access === 'paused';
  const ready = health?.ready && !creating && !restricted;
  const secret = containsCredential(draft);
  const canGenerate = !secret && ready && health.mode === 'agent' && draft.trim();
  const recent = savedProjects().slice(0, 3);
  function update(value: string) {
    setDraft(value);
    if (containsCredential(value)) sessionStorage.removeItem(draftKey('new'));
    else sessionStorage.setItem(draftKey('new'), value);
  }
  async function start(mode: 'sample' | 'repair' | 'project') {
    const sample = mode !== 'project';
    const repair = mode === 'repair';
    if (!ready || (!sample && !canGenerate) || (repair && (health.mode !== 'agent' || !health.verifier)))
      return;
    const text = draft.trim();
    setError('');
    setCreating(mode);
    try {
      const access = await create(
        repair ? '咖啡摊 · 修复演练' : sample ? '周末咖啡摊' : titleFor(text),
        sample,
        repair,
      );
      try {
        if (sample) await buildSample(access, repair);
        else await generate(access, text, null, imagePreferences(health, preferences));
      } catch (e) {
        sessionStorage.setItem(noticeKey(access.projectId), message(e));
        if (!sample) {
          sessionStorage.setItem(draftKey(access.projectId), text);
          sessionStorage.setItem(
            draftKey('images:' + access.projectId),
            JSON.stringify(imagePreferences(health, preferences)),
          );
        }
      }
      if (!sample) sessionStorage.removeItem(draftKey('new'));
      location.hash = 'project/' + access.projectId;
    } catch (e) {
      setError(message(e));
      setCreating(undefined);
    }
  }
  return (
    <main>
      <div className={restricted ? 'home' : 'home create-home'}>
        <div className="intro">
          <div className="cap">PROOF STUDIO</div>
          <h1>
            好点子，
            <br />
            <em>做出来。</em>
          </h1>
          <p>用一句话生成可试用的网页，再看 AI 实际操作、验收和修复。</p>
          {!health ? (
            <p role="status">正在打开工作台…</p>
          ) : restricted ? (
            <Showcase health={health} />
          ) : (
            <>
              <form
                className="paper-input"
                aria-label="自由创作"
                onSubmit={(e) => {
                  e.preventDefault();
                  void start('project');
                }}
              >
                <div className="creation-header split">
                  <label htmlFor="new-app">自由创作</label>
                  <div className="ideas" role="group" aria-label="填入需求示例">
                    {ideas.map(([icon, name, value]) => (
                      <button
                        type="button"
                        key={name}
                        disabled={!!creating}
                        onClick={() => {
                          update(value);
                          input.current?.focus();
                        }}
                      >
                        <Icon name={icon} />
                        {name}
                      </button>
                    ))}
                  </div>
                </div>
                <textarea
                  id="new-app"
                  ref={input}
                  aria-label="描述你想做的应用"
                  disabled={!!creating}
                  placeholder="比如，做一个可以和朋友平摊费用的旅行记账本……"
                  rows={3}
                  maxLength={8000}
                  value={draft}
                  onChange={(e) => update(e.target.value)}
                  onKeyDown={submitWithEnter}
                />
                <ImageOptions
                  health={health}
                  value={preferences}
                  update={setPreferences}
                  disabled={!!creating}
                />
                <div className="split">
                  <small>
                    {health.mode === 'fixture'
                      ? '暂未配置模型'
                      : health.images && (preferences.design || preferences.assets)
                        ? '图片费用为估算，模型用量另计'
                        : 'Shift + Enter 换行'}
                  </small>
                  <button className="ink" disabled={!canGenerate}>
                    {creating === 'project' ? '正在新建…' : '开始制作'} <Icon name="arrow" />
                  </button>
                </div>
              </form>
              {health.mode === 'agent' && health.verifier && (
                <small className="visual-disclosure">
                  <Icon name="camera" />
                  验收时，DeepSeek 会查看测试浏览器的页面状态和截图。请用虚构数据测试。
                </small>
              )}
              {secret && <p role="alert">需求里可能包含密钥，请先移除。</p>}
              {!health.ready && (
                <p role="alert">服务未就绪，请检查{!health.database ? '数据库连接' : '隔离构建镜像'}。</p>
              )}
              {health.ready && health.mode === 'fixture' && (
                <p role="status">配置模型后即可制作新应用。你也可以先试用下面的固定示例。</p>
              )}
              {error && <p role="alert">{error}</p>}
              <button className="sample" disabled={!ready} onClick={() => start('sample')}>
                {creating === 'sample' ? '正在打开…' : '试用固定示例'} <span>周末咖啡摊 · 不调用 AI</span>{' '}
                <Icon name="arrow" />
              </button>
            </>
          )}
          {!restricted && health?.ready && !health.verifier && <p role="status">验收未就绪，仍可制作和试用。</p>}
        </div>
        <div className="press-side">
          <img className="press" src="/press.svg" alt="打印出验收单的红色打印机" />
          {health && !restricted && (
            <WorkshopDemos health={health} creating={creating} repair={() => void start('repair')} />
          )}
        </div>
      </div>
      {recent.length > 0 && (
        <section className="shelf recent">
          <div className="split">
            <h2>继续制作</h2>
            <a className="text-action" href="#projects">
              全部项目 <Icon name="arrow" />
            </a>
          </div>
          <div className="projects">
            {recent.map((a) => (
              <ProjectCard key={a.projectId} access={a} />
            ))}
          </div>
        </section>
      )}
    </main>
  );
}

function ProjectCard({ access }: { access: Access }) {
  const [project, setProject] = useState<Project>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    load(access, controller.signal)
      .then(setProject)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [access.projectId]);
  const run = project?.runs.at(-1);
  const count = project?.builds.length ?? 0;
  const { latest, head, online: published } = editionState(project);
  const partial = run?.design?.options.find((item) => item.status === 'ready' && item.digest);
  const picture =
    screenshotFor(
      project?.runs.find((job) => job.id === latest?.runId),
      latest,
    ) ??
    (project && latest ? designFor(project, latest) : chosenPicture(run?.design)) ??
    (partial?.digest && (run?.status === 'running' || run?.status === 'waiting')
      ? { digest: partial.digest, label: '静态设计稿 · ' + partial.title }
      : undefined);
  function projectStatus() {
    if (!project) return failed ? '暂时无法加载' : '正在读取…';
    const state = jobStatus(run, project.builds.at(-1));
    if (
      head?.restored &&
      latest?.id === head.buildId &&
      head.createdAt > (run?.finishedAt ?? run?.createdAt ?? '')
    )
      return 'V' + head.number + ' · 已恢复';
    if (state === '验收通过') return 'V' + project.builds.at(-1)?.version + ' · 验收通过';
    if (state === '可以试用') return count + ' 份试用稿';
    return state;
  }
  const date = [
    run?.finishedAt,
    run?.createdAt,
    head?.createdAt,
    project?.project.createdAt,
    access.createdAt,
  ]
    .filter((item): item is string => !!item)
    .sort()
    .at(-1);
  return (
    <a className="project-card" href={'#project/' + access.projectId}>
      <div className="thumbnail">
        {picture ? (
          <ProofImage access={access} picture={picture} thumbnail />
        ) : (
          <img className="empty-thumbnail" src="/press.svg" alt="" />
        )}
      </div>
      <div className="split">
        <span className="edition">
          <Icon name={access.fixture ? 'cup' : 'bill'} /> {projectStatus()}
        </span>
        <Icon name="arrow" />
      </div>
      <h3>{access.name}</h3>
      {project && (
        <small>
          {project.versions.length} 个版本 · {published ? '已发布 V' + published.number : '未发布'}
        </small>
      )}
      <div className="split">
        <small>{date && formatDate(date)}</small>
        <span className="barcode" />
      </div>
    </a>
  );
}

function Shelf({ health }: { health?: Health }) {
  const projects = savedProjects();
  const canCreate = health && health.access !== 'guest' && health.access !== 'paused';
  return (
    <main className="shelf">
      <div className="split">
        <h2>我的项目</h2>
        {canCreate && (
          <a className="ink" href="#home">
            <Icon name="plus" /> 新建项目
          </a>
        )}
      </div>
      <p>这里显示在此浏览器中创建的项目。</p>
      {!projects.length && canCreate && (
        <div className="first-idea">
          <h3>第一份作品，可以从一杯咖啡开始。</h3>
          <p>{ideas[2][2]}</p>
          <a
            className="text-action"
            href="#home"
            onClick={() => {
              if (!sessionStorage.getItem(draftKey('new')))
                sessionStorage.setItem(draftKey('new'), ideas[2][2]);
            }}
          >
            {sessionStorage.getItem(draftKey('new')) ? '继续编辑已有草稿' : '编辑这条示例'}{' '}
            <Icon name="arrow" />
          </a>
        </div>
      )}
      {!projects.length && health && !canCreate && (
        <div className="first-idea">
          <h3>这个浏览器里还没有项目。</h3>
          <Showcase health={health} />
        </div>
      )}
      <div className="projects">
        {projects.map((a) => (
          <ProjectCard key={a.projectId} access={a} />
        ))}
        {canCreate && (
          <a className="new-card" href="#home">
            <Icon name="plus" /> {projects.length ? '新建应用' : '从一句话开始'}
          </a>
        )}
      </div>
    </main>
  );
}

function Header({ health, route, selected }: { health?: Health; route: string; selected?: Access }) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (event: Event) => {
      if (details.current && !details.current.contains(event.target as Node)) details.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);
  return (
    <header className="mast split">
      <div className="identity">
        <a href="#home" className="brand" aria-label="Proof 首页">
          <Star />
          Proof
        </a>
        {selected && (
          <>
            <span className="slash">/</span>
            <h1 title={selected.name}>{selected.name}</h1>
          </>
        )}
      </div>
      <nav>
        <details
          ref={details}
          onKeyDown={(e) => {
            if (e.key === 'Escape') e.currentTarget.open = false;
          }}
        >
          <summary aria-label={health?.access ? '工作台服务状态' : '本地服务状态'}>
            <i className={health?.ready ? '' : 'off'} />
            <span>
              {health
                ? health.ready
                  ? health.access === 'guest'
                    ? '公开试用'
                    : health.access === 'invited'
                      ? '已获邀请'
                      : health.access === 'paused'
                        ? '暂停制作'
                        : '本地就绪'
                  : '服务未就绪'
                : '检查中'}
            </span>
          </summary>
          <div className="health">
            数据库 · {health?.database ? '就绪' : '未连接'}
            <br />
            隔离构建 · {health?.builder ? '就绪' : '未连接'}
            <br />
            浏览器验收 · {health?.verifier ? '就绪' : '未就绪'}
            <br />
            模型 · {health?.mode === 'agent' ? 'DeepSeek 已配置' : '未启用'}
            <br />
            千问生图 · {health?.images ? '已配置' : '未启用'}
            <br />
            Pixabay · {health?.pixabay ? '已配置' : '未启用'}
          </div>
        </details>
        <a href={route === '#projects' ? '#home' : '#projects'}>
          <Icon name={route === '#projects' ? 'back' : 'folder'} />
          {route === '#projects' ? '回到首页' : '我的项目'}
        </a>
      </nav>
    </header>
  );
}

function App() {
  const [route, setRoute] = useState(location.hash);
  const [notice, setNotice] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [health, setHealth] = useState<Health>();
  useEffect(() => {
    let serial = 0;
    const check = async () => {
      const mine = ++serial;
      try {
        const state = await (await fetch('/api/health')).json();
        if (mine === serial) setHealth(state);
      } catch {
        if (mine === serial)
          setHealth({
            ready: false,
            builder: false,
            database: false,
            modelConfigured: false,
            mode: 'fixture',
          });
      }
    };
    const change = async () => {
      const code = takeInvitation(location.hash, () =>
        history.replaceState(null, '', location.pathname + '#home'),
      );
      setRoute(location.hash);
      window.scrollTo(0, 0);
      if (code !== undefined) {
        setRedeeming(true);
        try {
          await redeem(code);
          setNotice('');
        } catch (e) {
          setNotice(e instanceof TypeError ? '邀请验证暂时不可用，请稍后重新打开链接。' : message(e));
        }
        await check();
        setRedeeming(false);
      } else await check();
    };
    window.addEventListener('hashchange', change);
    void change();
    const timer = window.setInterval(check, 30000);
    window.addEventListener('online', check);
    return () => {
      serial++;
      window.removeEventListener('hashchange', change);
      window.removeEventListener('online', check);
      clearInterval(timer);
    };
  }, []);
  const selected = route.startsWith('#project/')
    ? savedProjects().find((a) => route === '#project/' + a.projectId)
    : undefined;
  return (
    <div className={selected ? 'studio' : 'shell'}>
      <Header health={health} route={route} selected={selected} />
      {notice && (
        <p role="alert" className="invitation-note">
          {notice}
        </p>
      )}
      {redeeming ? (
        <main className="shelf" role="status">
          正在验证邀请…
        </main>
      ) : selected ? (
        <Workbench access={selected} key={selected.projectId} health={health} />
      ) : route === '#projects' ? (
        <Shelf health={health} />
      ) : route.startsWith('#project/') ? (
        <main className="shelf">
          <h2>此浏览器没有该项目的访问凭证。</h2>
          <a href="#home">回到首页</a>
        </main>
      ) : (
        <Home health={health} />
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
