"""Shared operations for Proof's offline backup and restore commands."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parents[1]
# The repository and its source ZIP contain code/ next to docs/. A deployed
# tarball starts at the application directory and has no enclosing checkout.
REPOSITORY_ROOT = ROOT.parent if ROOT.name == 'code' and (
    (ROOT.parent / '.git').exists() or (ROOT.parent / 'docs').is_dir()
) else ROOT
DEFAULT_BUILDS = Path(os.getenv('PROOF_STORE_ROOT') or ROOT / '.proof' / 'builds')
# Use only project-owned, content-addressed files. No recursive checkout tar.
HASH = r'[0-9a-f]{64}'
ARTIFACT = re.compile(rf'(?:{HASH}\.html|sources/{HASH}\.json|images/{HASH}\.webp|evidence/{HASH})')
FOLDERS = ('sources', 'images', 'evidence')
DB_NAME = re.compile(r'[a-z][a-z0-9_]{0,62}')
TOOLS_ENV = {k: os.environ[k] for k in ('PATH', 'HOME', 'TMPDIR', 'DOCKER_CONFIG', 'DOCKER_CONTEXT',
             'DOCKER_HOST', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY') if k in os.environ}


class Failure(Exception):
    """Only fixed, non-sensitive diagnostics may be printed."""


def require(condition, message):
    if not condition:
        raise Failure(message)


def main(action):
    os.umask(0o077)
    try:
        action()
    except Failure as exc:
        sys.exit(str(exc))
    except (OSError, ValueError, tarfile.TarError, EOFError, subprocess.SubprocessError):
        sys.exit('操作失败。请核对依赖、文件权限、磁盘空间和备份格式。')


class Parser(argparse.ArgumentParser):
    def error(self, message):
        self.exit(2, '参数无效，运行 --help 查看用法。\n')


def parser(description):
    args = Parser(description=description, allow_abbrev=False)
    args.add_argument('--compose', nargs='?', const=ROOT / 'compose.yaml', type=Path, metavar='FILE',
                      help='使用已运行的 Compose db，可指定 Compose 文件')
    args.add_argument('--user', default='proof', help='PostgreSQL 用户名，默认 proof')
    return args


def run(command, message, *, env=TOOLS_ENV, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE):
    # Do not forward tool stderr. A database diagnostic can contain row data.
    result = subprocess.run(command, env=env, stdin=stdin, stdout=stdout, stderr=subprocess.DEVNULL)
    require(result.returncode == 0, message)
    return result.stdout


def compose(file):
    # exec does not need the server's password. Avoid Compose loading any .env.
    return ['docker', 'compose', '--env-file', os.devnull, '-f', str(file.resolve())]


class Postgres:
    def __init__(self, args):
        require(DB_NAME.fullmatch(args.user), '数据库角色名无效。')
        self.user = args.user
        self.env = dict(TOOLS_ENV)
        self.prefix = []
        if args.compose:
            self.env['POSTGRES_PASSWORD'] = 'unused-for-exec'
            self.prefix = [*compose(args.compose), 'exec', '-T', 'db']
        else:
            require(os.getenv('PGHOST'), '请明确设置 PGHOST 或使用 --compose。')
            for k in ('PGHOST', 'PGPORT', 'PGPASSFILE', 'PGSSLMODE', 'PGSSLROOTCERT',
                      'PGSSLCERT', 'PGSSLKEY', 'PGCONNECT_TIMEOUT'):
                if k in os.environ:
                    self.env[k] = os.environ[k]

    def call(self, tool, *args, **io):
        return run([*self.prefix, tool, '-w', '-U', self.user, *args],
                   f'{tool} 失败。请检查连接、数据库名称、权限及工具版本。', env=self.env, **io)

    def sql(self, db, query):
        return self.call('psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', query).decode().splitlines()

    def inventory(self, db, files):
        # Keep private row contents out of the manifest and all diagnostics.
        rows = self.sql(db, """
          SELECT json_build_object(
            'migration', (SELECT max(version) FROM public.proof_migrations),
            'projects', (SELECT count(*) FROM public.projects),
            'versions', (SELECT count(*) FROM public.versions),
            'published', (SELECT count(publication_key) FROM public.projects),
            'runs', (SELECT count(*) FROM public.runs),
            'running', (SELECT count(*) FROM public.runs WHERE status='running'),
            'builds', (SELECT count(*) FROM public.builds),
            'snapshots', (SELECT count(*) FROM public.snapshots),
            'reviews', (SELECT count(*) FROM public.review_attempts));
          SELECT digest || '.html' FROM public.builds
          UNION SELECT 'sources/' || digest || '.json' FROM public.snapshots
          UNION SELECT 'images/' || (digest #>> '{}') || '.webp' FROM public.runs,
              LATERAL jsonb_path_query(metadata, '$.**.digest') digest
          UNION SELECT 'evidence/' || (report->>'video') FROM public.review_attempts WHERE report->>'video' IS NOT NULL
          UNION SELECT 'evidence/' || (step->>'screenshot') FROM public.review_attempts,
              LATERAL jsonb_array_elements(report->'steps') step WHERE step->>'screenshot' IS NOT NULL
          UNION SELECT 'evidence/' || (step->'judgment'->>side) FROM public.review_attempts,
              LATERAL jsonb_array_elements(report->'steps') step, unnest(ARRAY['before', 'after']) side
              WHERE step->'judgment'->>side IS NOT NULL
          UNION SELECT 'evidence/' || (frame->>'screenshot') FROM public.review_attempts,
              LATERAL jsonb_array_elements(report->'visual'->'frames') frame WHERE frame->>'screenshot' IS NOT NULL;
        """)
        require(rows, '未能检查 Proof 数据库。')
        counts = json.loads(rows[0])
        if counts['migration'] >= 5:
            rows.extend(self.sql(db, """SELECT digest || '.html' FROM public.proof_demo
                  UNION SELECT 'evidence/' || video FROM public.proof_demo"""))
        require(not counts['running'], '仍有运行中的任务。请先停止写入并等待任务结束。')
        require(set(rows[1:]) <= files, '缺少数据库引用的构建、源码、图片或验收文件。')
        return counts


def sha256(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        digest.update(chunk)
    return digest.hexdigest()


def regular(path):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, '拒绝链接或非普通文件。')
    return info


def add_file(archive, source, name):
    size = regular(source).st_size
    with open(source, 'rb', opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW)) as stream:
        digest = sha256(stream)
        if name.startswith('builds/'):
            require(digest == source.stem, '构建产物摘要与文件名不匹配。')
        stream.seek(0)
        entry = tarfile.TarInfo(name)
        entry.mode, entry.size = 0o400, size
        archive.addfile(entry, stream)
        return digest


def add_builds(archive, root):
    files = set()
    require(stat.S_ISDIR(root.lstat().st_mode), '构建根目录无效。')
    for folder in ('', *FOLDERS):
        directory = root / folder
        if folder and not os.path.lexists(directory):
            continue
        require(stat.S_ISDIR(directory.lstat().st_mode), '构建子目录无效。')
        for source in sorted(directory.iterdir()):
            name = source.relative_to(root).as_posix()
            if name in FOLDERS:
                continue
            require(ARTIFACT.fullmatch(name), '构建目录内存在未知文件。请先隔离并核查。')
            add_file(archive, source, 'builds/' + name)
            files.add(name)
    return files
