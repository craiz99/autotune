import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioEngine } from '../../src/audio/audioEngine'
import { useDawStore } from '../../src/store/dawStore'

describe('project replacement', () => {
  let engine: AudioEngine

  beforeEach(() => {
    engine = new AudioEngine()
    vi.spyOn(engine, 'init').mockImplementation(() => undefined)
    useDawStore.getState().newProject()
    useDawStore.getState().addTrack('vocal')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    useDawStore.getState().newProject()
  })

  it.each(['newProjectAndClearWebSession', 'openProject', 'loadDemoSession'] as const)(
    'keeps edits and undo history when canceling %s',
    async (action) => {
      const before = useDawStore.getState()
      engine.confirmReplacement = vi.fn(async () => 'cancel' as const)
      await engine[action]()
      expect(engine.confirmReplacement).toHaveBeenCalledOnce()
      expect(useDawStore.getState()).toBe(before)
    },
  )

  it.each([{ canceled: true }, { canceled: false, error: 'Disk full' }])(
    'does not replace the session after an unsuccessful save (%j)',
    async (result) => {
      const before = useDawStore.getState()
      const beginSaveProject = vi.fn(async () => result)
      const resetActiveProject = vi.fn()
      vi.stubGlobal('window', { intonApi: { beginSaveProject, resetActiveProject } })
      engine.confirmReplacement = async () => 'save'
      await engine.newProjectAndClearWebSession()
      expect(beginSaveProject).toHaveBeenCalledOnce()
      expect(resetActiveProject).not.toHaveBeenCalled()
      expect(useDawStore.getState().project).toBe(before.project)
      expect(useDawStore.getState().past).toBe(before.past)
      expect(useDawStore.getState().isDirty).toBe(true)
    },
  )

  it('does not discard newer edits made during a save', async () => {
    const openProject = vi.fn()
    vi.stubGlobal('window', {
      intonApi: {
        openProject,
        beginSaveProject: async () => ({ transferId: 'save', assetIdsToUpload: [] }),
        commitProjectSave: async () => {
          useDawStore.getState().addTrack('vocal')
          return { ok: true }
        },
      },
    })
    engine.confirmReplacement = async () => 'save'
    await engine.openProject()
    expect(openProject).not.toHaveBeenCalled()
    expect(useDawStore.getState().isDirty).toBe(true)
  })
})
