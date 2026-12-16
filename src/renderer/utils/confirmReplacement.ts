/** Keep the session intact on Escape, browser back, or an explicit Cancel. */
export function confirmReplacement(downloaded = false): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog')
    dialog.className = 'replace-session'
    dialog.setAttribute('aria-labelledby', 'replace-title')
    dialog.innerHTML = `
      <form method="dialog">
        <h2 id="replace-title">Save changes before replacing this session?</h2>
        <p>Discarding removes your unsaved edits and recordings.</p>
        <div>
          <button class="sw-btn" value="cancel" autofocus>Cancel</button>
          <button class="sw-btn" value="discard">Discard</button>
          <button class="sw-btn" value="save">Save</button>
        </div>
      </form>`
    if (downloaded) {
      dialog.querySelector('h2')!.textContent = 'Did the project download finish?'
      dialog.querySelector('p')!.textContent = 'Check that the .inton file was saved before replacing this session.'
      dialog.querySelector('[value="discard"]')!.remove()
      dialog.querySelector('[value="save"]')!.textContent = 'Saved, continue'
    }
    dialog.addEventListener('keydown', (event) => event.stopPropagation())
    dialog.addEventListener('close', () => {
      dialog.remove()
      const choice = dialog.returnValue
      resolve(choice === 'save' || choice === 'discard' ? choice : 'cancel')
    }, { once: true })
    document.body.appendChild(dialog)
    dialog.showModal()
  })
}
