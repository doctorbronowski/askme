import { appPath } from '../api.ts'

function SiteNav({ current }: { current?: 'ask' | 'trigger' }) {
  return (
    <header className="site-header">
      <nav className="site-nav" aria-label="Main navigation">
        <a href={appPath('askaway')} aria-current={current === 'ask' ? 'page' : undefined}>Ask Me</a>
        <a href={appPath('trigger')} aria-current={current === 'trigger' ? 'page' : undefined}>Trigger</a>
      </nav>
    </header>
  )
}

export default SiteNav
