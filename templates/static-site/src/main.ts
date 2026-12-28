// The button that switches between light and dark. Until somebody uses it, the page follows the system.
const { style } = document.documentElement
style.colorScheme = localStorage.getItem('theme') ?? ''

document.querySelector('#theme')!.addEventListener('click', () => {
  const system = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  const current = style.colorScheme || system
  style.colorScheme = current === 'dark' ? 'light' : 'dark'
  localStorage.setItem('theme', style.colorScheme)
})

export {}
