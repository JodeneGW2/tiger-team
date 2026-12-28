const toggle = document.querySelector<HTMLButtonElement>('[data-policy-toggle]');

const sections = Array.from(document.querySelectorAll<HTMLDetailsElement>('.qm-policy-section'));

const openTarget = (): void => {
  const target = document.getElementById(decodeURIComponent(window.location.hash.slice(1)));

  if (target instanceof HTMLDetailsElement) target.open = true;
};

openTarget();

window.addEventListener('hashchange', openTarget);

if (toggle) {
  const hasClosedSection = () => sections.some(section => !section.open);

  const updateLabel = () => {
    toggle.textContent = hasClosedSection() ? 'Open all sections' : 'Close all sections';
  };

  for (const section of sections) section.addEventListener('toggle', updateLabel);

  toggle.addEventListener('click', () => {
    const open = hasClosedSection();

    for (const section of sections) section.open = open;
    updateLabel();
  });

  updateLabel();
  toggle.removeAttribute('hidden');
}
