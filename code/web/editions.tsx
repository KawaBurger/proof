import { useState } from 'react';
import type { Project, Version } from './client.js';
import { Dialog, formatDate, Icon } from './ui.js';
import { title, type Build } from './review.js';

export type View = { build: Build; versionId?: string };
export type Select = (build: Build, version?: Version) => void;
export type EditionCommand =
  | { action: 'publish'; version: Version }
  | { action: 'restore'; version: Version; expectedHeadId: string | null }
  | { action: 'unpublish' };

// A restore makes a new version without duplicating either the build or the
// report. The version ID is part of the view even when the frame stays mounted.
export function editionState(data?: Project, pin?: View) {
  const builds = data?.builds ?? [];
  const versions = data?.versions ?? [];
  const head = versions.find((v) => v.id === data?.currentVersionId);
  const online = versions.find((v) => v.id === data?.publishedVersionId);
  const run = data?.runs.at(-1);
  const candidate = run?.status === 'running' ? builds.find((b) => b.runId === run.id) : undefined;
  // Keep showing the chosen source while an edit of an older version starts.
  // A reply or failed branch leaves the durable working pointer unchanged.
  const base =
    !candidate && (run?.status === 'running' || run?.status === 'waiting')
      ? builds.find((b) => b.id === run.baseBuildId)
      : undefined;
  const latest = candidate ?? base ?? builds.find((b) => b.id === data?.workingBuildId) ?? builds.at(-1);
  const original = (build?: Build) => versions.find((v) => v.buildId === build?.id && !v.restored);
  const baseVersion = base && versions.find((v) => v.id === run?.baseVersionId && v.buildId === base.id);
  const working = baseVersion ?? (head && head.buildId === latest?.id ? head : original(latest));
  const pinned = builds.find((b) => b.id === pin?.build.id);
  const replaced = !!pin && !pinned && pin.build.runId === latest?.runId;
  const selected = pinned ?? (replaced ? pin!.build : latest);
  const version = pinned
    ? (versions.find((v) => v.id === pin?.versionId && v.buildId === pinned.id) ?? original(pinned))
    : replaced
      ? undefined
      : working;
  const history = selected?.id !== latest?.id || version?.id !== working?.id;
  const editable = !replaced && (!history || !!version);
  const source = versions.find((v) => v.id === version?.sourceVersionId);
  const label = version ? 'V' + version.number : selected ? title(selected, builds.indexOf(selected)) : '';
  return { latest, selected, version, source, working, head, online, replaced, history, editable, label };
}
export type EditionState = ReturnType<typeof editionState>;

export function History({
  data,
  editions,
  select,
}: {
  data: Project;
  editions: EditionState;
  select: Select;
}) {
  const { version, selected, working, latest, replaced, history, head, online } = editions;
  if (!selected) return null;
  return (
    <div className="bar-left">
      <label className="history" title={'当前试用 ' + selected.digest}>
        <Icon name="clock" />
        <select
          aria-label="试用稿历史"
          value={version?.id ?? selected.id}
          onChange={(event) => {
            const id = event.target.value;
            const edition = data.versions.find((v) => v.id === id);
            const build = data.builds.find((b) => b.id === (edition?.buildId ?? id));
            if (build) select(build, edition);
          }}
        >
          {replaced && <option value={selected.id}>修复前的试用稿</option>}
          {data.builds
            .map(
              (build, i) =>
                !build.version && (
                  <option key={build.id} value={build.id}>
                    {title(build, i)}
                    {build.id === latest?.id ? ' · 最新' : ''}
                  </option>
                ),
            )
            .reverse()}
          {data.versions
            .map((v) => (
              <option key={v.id} value={v.id}>
                V{v.number}
                {v.id === head?.id ? ' · 当前' : ''}
                {v.id === online?.id ? ' · 线上' : ''}
                {v.restored ? ' · 恢复' : ''}
              </option>
            ))
            .reverse()}
        </select>
        <Icon name="chevron" />
      </label>
      {history && !replaced && latest && (
        <button className="text-action" onClick={() => select(latest, working)}>
          返回最新
        </button>
      )}
    </div>
  );
}

export function VersionBar({
  data,
  editions,
  locked,
  change,
  compare,
}: {
  data: Project;
  editions: EditionState;
  locked: boolean;
  change: (command: EditionCommand) => void;
  compare?: () => void;
}) {
  const [dialog, setDialog] = useState<'publish' | 'restore' | 'unpublish'>();
  const [copied, setCopied] = useState(false);
  const publication = data.publicationUrl;
  const { label, version, source, head, online, replaced } = editions;
  const published = !!version && version.id === online?.id;
  function close() {
    setDialog(undefined);
    setCopied(false);
  }
  async function copy() {
    if (!publication) return;
    try {
      await navigator.clipboard.writeText(publication);
      setCopied(true);
    } catch {
      document.querySelector<HTMLInputElement>('#publication-url')?.select();
    }
  }
  return (
    <div className="version-bar">
      <div className="edition-labels">
        <b>查看 {replaced ? '修复前稿' : label}</b>
        {source && (
          <span>
            {version?.restored ? '恢复自' : '基于'} V{source.number}
          </span>
        )}
        <span>{head ? '当前 V' + head.number : '暂无正式版'}</span>
        {online && publication ? (
          <a href={publication} target="_blank" rel="noopener noreferrer">
            线上 V{online.number}
            <Icon name="arrow" />
          </a>
        ) : (
          <span>未发布</span>
        )}
      </div>
      <div className="version-actions">
        {compare && (
          <button onClick={compare}>
            <Icon name="camera" />
            对照设计稿
          </button>
        )}
        {version && version.id !== head?.id && (
          <button disabled={locked} onClick={() => setDialog('restore')}>
            恢复 V{version.number}
          </button>
        )}
        {(version || online) && (
          <button className="ink publish" onClick={() => setDialog('publish')}>
            <Icon name="publish" />
            {published || !version ? '管理发布' : '发布 V' + version.number}
          </button>
        )}
      </div>
      {dialog === 'restore' && version && (
        <Dialog label={'恢复 V' + version.number} close={close}>
          <div className="confirm-body">
            <p>将 V{version.number} 保存为新的当前版本。所有历史版本和线上内容都会保留。</p>
            <small>直接复用原来的应用和验收记录，无需重新制作，也不会调用模型。</small>
            <div className="confirm-actions">
              <button onClick={close}>取消</button>
              <button
                className="ink"
                disabled={locked}
                onClick={() => {
                  close();
                  change({ action: 'restore', version, expectedHeadId: data.currentVersionId });
                }}
              >
                确认恢复 V{version.number}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {dialog === 'publish' && (
        <Dialog label={version && !published ? '发布 V' + version.number : '管理发布'} close={close}>
          <div className="confirm-body">
            {online && publication ? (
              <div className="published-edition">
                <div className="split">
                  <a href={publication} target="_blank" rel="noopener noreferrer">
                    查看线上 V{online.number} <Icon name="arrow" />
                  </a>
                  <button className="text-action" disabled={locked} onClick={() => setDialog('unpublish')}>
                    取消发布
                  </button>
                </div>
                <div className="split">
                  <input
                    id="publication-url"
                    value={publication}
                    aria-label="发布链接"
                    readOnly
                    onFocus={(e) => e.target.select()}
                  />
                  <button onClick={copy}>
                    <Icon name={copied ? 'check' : 'copy'} />
                    {copied ? '已复制' : '复制'}
                  </button>
                </div>
              </div>
            ) : (
              <p>这个项目还没有发布。</p>
            )}
            {version && !published && (
              <>
                <p>
                  即将发布 <b>V{version.number}</b>（{formatDate(version.createdAt)}）
                  {online ? '，替换线上 V' + online.number : ''}。
                </p>
                <small>
                  能访问此服务且持有链接的人都可以打开这份应用。链接不包含制作对话、源码快照或验收记录。
                </small>
                <div className="confirm-actions">
                  <button onClick={close}>取消</button>
                  <button
                    className="ink"
                    disabled={locked}
                    onClick={() => {
                      close();
                      change({ action: 'publish', version });
                    }}
                  >
                    确认发布 V{version.number}
                  </button>
                </div>
              </>
            )}
          </div>
        </Dialog>
      )}
      {dialog === 'unpublish' && online && (
        <Dialog label={'取消发布 V' + online.number} close={close}>
          <div className="confirm-body">
            <p>现有发布链接将无法打开应用。工作台里的版本和记录都会保留。</p>
            <div className="confirm-actions">
              <button onClick={() => setDialog('publish')}>返回</button>
              <button
                className="ink"
                disabled={locked}
                onClick={() => {
                  close();
                  change({ action: 'unpublish' });
                }}
              >
                确认取消发布
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
