import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import ProvidersView from './ProvidersView.vue';
import { useProvidersStore } from '../stores/providers.js';

describe('initial provider detection history', () => {
  it('explains how to make an enabled empty catalog selectable', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useProvidersStore();
    vi.spyOn(store, 'fetchProviders').mockResolvedValue(undefined);
    store.providers = [{ id: 'xai-default', name: 'xAI', kind: 'xai', isBuiltIn: true, enabled: true, models: [] }];
    const wrapper = mount(ProvidersView, { global: { plugins: [pinia], stubs: { ProviderForm: true } } });
    expect(wrapper.text()).toContain('Discover or configure models');
    expect(wrapper.text()).toContain('before selecting this provider');
  });
  it('shows historical results and makes clear that login was not checked', () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const store = useProvidersStore();
    vi.spyOn(store, 'fetchProviders').mockResolvedValue(undefined);
    store.providers = [
      { id: 'a', name: 'Detected', isBuiltIn: true, initialDetection: { outcome: 'detected' } },
      { id: 'b', name: 'Missing', isBuiltIn: true, initialDetection: { outcome: 'not_detected', reason: 'missing' } },
      { id: 'c', name: 'Timed out', isBuiltIn: true, initialDetection: { outcome: 'indeterminate', reason: 'timeout' } },
      { id: 'd', name: 'Existing', isBuiltIn: true, initialDetection: null },
    ];
    const wrapper = mount(ProvidersView, { global: { plugins: [pinia], stubs: { ProviderForm: true } } });
    const cards = wrapper.findAll('.provider-card');
    expect(cards[0].text()).toContain('Initial detection: Detected');
    expect(cards[1].text()).toContain('Initial detection: Not detected');
    expect(cards[2].text()).toContain('Initial detection: Indeterminate');
    expect(cards[3].text()).toContain('Initial detection: History unavailable');
    expect(wrapper.text()).toContain('does not verify login');
  });
});
