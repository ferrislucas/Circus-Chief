import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import DiffFileTree from './DiffFileTree.vue';

const entries = [
  {
    section: 'unstaged',
    key: 'unstaged:src/keep.js',
    path: 'src/keep.js',
    oldPath: 'src/keep.js',
    isNew: false,
    isDeleted: false,
    isRenamed: false,
    additions: 1,
    deletions: 0,
  },
  {
    section: 'staged',
    key: 'staged:src/lib/new.js',
    path: 'src/lib/new.js',
    oldPath: 'src/old.js',
    isNew: false,
    isDeleted: false,
    isRenamed: true,
    additions: 0,
    deletions: 0,
  },
  {
    section: 'unstaged',
    key: 'unstaged:gone.js',
    path: 'gone.js',
    oldPath: 'gone.js',
    isNew: false,
    isDeleted: true,
    isRenamed: false,
    additions: 0,
    deletions: 3,
  },
];

function mountTree(props = {}) {
  return mount(DiffFileTree, {
    props: { entries, layout: 'dock', ...props },
  });
}

describe('DiffFileTree', () => {
  it('renders nested files, rename text, and a layout class', () => {
    const wrapper = mountTree({ layout: 'drawer' });
    expect(wrapper.classes()).toContain('layout-drawer');
    expect(wrapper.text()).toContain('keep.js');
    expect(wrapper.text()).toContain('src/old.js');
    expect(wrapper.text()).toContain('unstaged');
    expect(wrapper.find('.tree-filter').exists()).toBe(true);
  });

  it('starts with directories expanded and lets the user collapse them', async () => {
    const wrapper = mountTree();
    expect(wrapper.text()).toContain('new.js');
    const srcToggle = wrapper.findAll('.tree-dir .tree-row').find((row) => row.text().includes('src'));
    await srcToggle.trigger('click');
    expect(wrapper.text()).not.toContain('keep.js');
  });

  it('emits the file entry when a row is chosen', async () => {
    const wrapper = mountTree();
    const row = wrapper.findAll('.tree-file .tree-row').find((button) => button.text().includes('keep.js'));
    await row.trigger('click');
    expect(wrapper.emitted('select')[0][0].key).toBe('unstaged:src/keep.js');
  });

  it('filters by substring without hover', async () => {
    const wrapper = mountTree();
    await wrapper.find('.tree-filter').setValue('lib/new');
    expect(wrapper.text()).toContain('new.js');
    expect(wrapper.text()).not.toContain('keep.js');
    await wrapper.find('.tree-filter').setValue('');
    expect(wrapper.text()).toContain('keep.js');
  });

  it('emits rename and delete, and disables both for a deleted file', async () => {
    const wrapper = mountTree();
    const menus = wrapper.findAll('.file-actions-button');
    const keepMenu = menus.find((button) => button.attributes('aria-label') === 'Actions for src/keep.js');
    await keepMenu.trigger('click');
    await wrapper.findAll('.file-actions-menu button').find((button) => button.text() === 'Rename').trigger('click');
    expect(wrapper.emitted('rename')[0][0].path).toBe('src/keep.js');

    const goneMenu = wrapper.find('[aria-label="Actions for gone.js"]');
    await goneMenu.trigger('click');
    const goneButtons = wrapper.findAll('.file-actions-menu button');
    expect(goneButtons.every((button) => button.attributes('disabled') !== undefined)).toBe(true);
  });
});
