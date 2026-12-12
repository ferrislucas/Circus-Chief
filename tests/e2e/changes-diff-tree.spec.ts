import { test, expect } from '@playwright/test';
import { execSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cleanupAll, navigateAndWait, seedProject, seedSession } from './helpers';

function git(cwd: string, command: string) {
  return execSync(`git ${command}`, { cwd, encoding: 'utf8' });
}

function prepareRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cc-changes-e2e-'));
  git(root, 'init -b main');
  git(root, 'config user.email e2e@test.local');
  git(root, 'config user.name e2e');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'keep.js'), 'export const keep = 1;\n');
  writeFileSync(join(root, 'src', 'old.js'), 'export const old = 1;\n');
  writeFileSync(join(root, 'src', 'remove.js'), 'export const remove = 1;\n');
  writeFileSync(join(root, 'README.md'), 'readme\n');
  git(root, 'add .');
  git(root, '-c user.email=e2e@test.local -c user.name=e2e commit -m init');
  mkdirSync(join(root, 'src', 'lib'), { recursive: true });
  git(root, 'mv src/old.js src/lib/new.js');
  writeFileSync(join(root, 'src', 'keep.js'), `export const keep = 1;\nexport const extra = '${'x'.repeat(180)}';\n`);
  git(root, 'rm src/remove.js');
  mkdirSync(join(root, 'src', 'notes'), { recursive: true });
  writeFileSync(join(root, 'src', 'notes', 'added.txt'), 'brand new\n');
  writeFileSync(join(root, 'src', 'notes', 'drop.txt'), 'drop me\n');
  return root;
}

async function noPageOverflow(page: import('@playwright/test').Page) {
  const fits = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  expect(fits).toBe(true);
}

test.describe('Changes diff tree', () => {
  let root: string;

  test.beforeEach(async () => {
    await cleanupAll();
    root = prepareRepo();
  });

  test.afterEach(async () => {
    await cleanupAll();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  test('navigates, renames, and deletes from the changed-files tree', async ({ page }) => {
    test.setTimeout(90_000);
    const project = await seedProject('Changes Tree', root);
    const session = await seedSession(project.id, {
      prompt: 'Review the diff',
      name: 'Changes Tree',
      startImmediately: false,
      gitMode: 'current',
    });

    const shots = join(process.cwd(), '.screenshots-tmp');
    mkdirSync(shots, { recursive: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await navigateAndWait(page, `/sessions/${session.id}/changes`, { waitFor: '.files-toggle' });
    await expect(page.getByRole('link', { name: /Changes/ })).toBeVisible();
    await expect(page.locator('.diff-file-tree')).toHaveCount(0);
    await page.screenshot({ path: join(shots, 'changes-diff-desktop-collapsed.png'), fullPage: true });

    await page.locator('.files-toggle').click();
    await expect(page.locator('.diff-file-tree')).toBeVisible();
    await expect(page.locator('.changes-stage')).toHaveClass(/is-docked/);
    await expect(page.getByText('src/old.js')).toBeVisible();
    await expect(page.locator('.diff-file').first()).toBeVisible();
    await page.screenshot({ path: join(shots, 'changes-diff-desktop-tree.png'), fullPage: true });

    await page.locator('.tree-filter').fill('notes/added');
    await expect(page.locator('.tree-file')).toHaveCount(1);
    await page.locator('.tree-filter').fill('');
    await expect(page.locator('.tree-file')).toHaveCount(5);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.tree-close').click();
    await expect(page.locator('.diff-file-tree')).toHaveCount(0);
    await noPageOverflow(page);
    await page.screenshot({ path: join(shots, 'changes-diff-mobile-collapsed.png'), fullPage: true });

    await page.locator('.files-toggle').click();
    await expect(page.locator('.tree-scrim')).toBeVisible();
    await expect(page.locator('.changes-stage')).toHaveClass(/is-drawer/);
    await noPageOverflow(page);
    await page.screenshot({ path: join(shots, 'changes-diff-mobile-tree.png'), fullPage: true });

    await page.setViewportSize({ width: 320, height: 693 });
    await noPageOverflow(page);
    await page.locator('.tree-file', { hasText: 'keep.js' }).locator('.tree-row').click();
    await expect(page.locator('.diff-file-tree')).toHaveCount(0);
    await expect(page.locator('[data-file-key="unstaged:src/keep.js"]')).toHaveClass(/is-selected/);
    await expect(page.locator('[data-file-key="unstaged:src/keep.js"] .diff-line-content').first()).toBeVisible();
    await noPageOverflow(page);

    await page.setViewportSize({ width: 1280, height: 800 });
    const tree = page.locator('.diff-file-tree');
    await page.locator('.files-toggle').click();
    await tree.getByRole('button', { name: 'Actions for src/notes/drop.txt' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await page.getByRole('button', { name: 'Cancel' }).click();
    expect(existsSync(join(root, 'src', 'notes', 'drop.txt'))).toBe(true);

    await tree.getByRole('button', { name: 'Actions for src/notes/added.txt' }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await page.getByLabel('New path').fill('src/notes/renamed.txt');
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(page.locator('.diff-file-path', { hasText: 'src/notes/renamed.txt' })).toBeVisible();
    expect(existsSync(join(root, 'src', 'notes', 'renamed.txt'))).toBe(true);
    expect(existsSync(join(root, 'src', 'notes', 'added.txt'))).toBe(false);
    expect(git(root, 'status --short --untracked-files=all')).toContain('?? src/notes/renamed.txt');

    await tree.getByRole('button', { name: 'Actions for src/keep.js' }).click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    await page.getByLabel('New path').fill('src/lib/new.js');
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await expect(page.locator('.git-status-error')).toContainText('Destination already exists');
    expect(readFileSync(join(root, 'src', 'keep.js'), 'utf8')).toContain('export const keep');
    await page.getByRole('button', { name: 'Cancel' }).click();

    await tree.getByRole('button', { name: 'Actions for src/notes/drop.txt' }).click();
    await page.getByRole('menuitem', { name: 'Delete' }).click();
    await expect(page.getByRole('dialog')).toContainText('src/notes/drop.txt');
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(page.locator('.diff-file-path', { hasText: 'src/notes/drop.txt' })).toHaveCount(0);
    expect(existsSync(join(root, 'src', 'notes', 'drop.txt'))).toBe(false);

    const commits = git(root, 'rev-list --count HEAD');
    expect(commits.trim()).toBe('1');
  });
});
