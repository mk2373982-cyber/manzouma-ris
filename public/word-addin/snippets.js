/* global module */
(function () {
  'use strict';

  const STORAGE_KEY = 'manzouma_word_custom_snippets_v1';

  const BUILTIN_SNIPPETS = [
    {
      code: '#nl',
      title: 'Normal Liver (كبد طبيعي)',
      modality: 'US/CT',
      text: 'Liver is normal in size, smooth contour, and homogenous parenchymal echotexture/attenuation with no focal lesions or intrahepatic biliary radicle dilatation.'
    },
    {
      code: '#nk',
      title: 'Normal Kidneys (كليتان طبيعيتان)',
      modality: 'US/CT',
      text: 'Both kidneys are normal in size, site, shape, and parenchymal thickness with preserved corticomedullary differentiation. No radiopaque/echogenic calculi, focal masses, or hydronephrosis.'
    },
    {
      code: '#nbrain',
      title: 'Normal Brain (مخ طبيعي)',
      modality: 'CT/MRI',
      text: 'Normal cerebral and cerebellar parenchymal attenuation/signal intensity with preserved grey-white matter differentiation. No acute intracranial hemorrhage, infarction, mass effect, or midline shift. Ventricular system and basal cisterns appear normal and symmetrical.'
    },
    {
      code: '#nchest',
      title: 'Normal Chest (صدر طبيعي)',
      modality: 'CT/X-Ray',
      text: 'Both lung fields are clear with normal bronchovascular markings and no focal consolidation, pleural effusion, or pneumothorax. Normal cardiomediastinal silhouette.'
    },
    {
      code: '#ngb',
      title: 'Normal Gallbladder (مرارة طبيعية)',
      modality: 'US/CT',
      text: 'Gallbladder is physiologically distended with thin regular wall and clear lumen; no calculi, sludge, or pericholecystic fluid.'
    },
    {
      code: '#nsp',
      title: 'Normal Spleen & Pancreas',
      modality: 'US/CT',
      text: 'Spleen and pancreas are normal in size and homogenous parenchymal texture with no focal lesions or peripancreatic fluid collection.'
    },
    {
      code: '#npelvis',
      title: 'Normal Urinary Bladder',
      modality: 'US/CT',
      text: 'Urinary bladder is adequately distended with normal regular wall thickness and clear lumen; no intraluminal calculi, masses, or free pelvic fluid.'
    },
    {
      code: '#nspine',
      title: 'Normal Spine Alignment',
      modality: 'MRI/X-Ray',
      text: 'Preserved vertebral body heights, alignment, and intervertebral disc spaces with normal marrow signal and no acute fracture, spondylolisthesis, or significant spinal canal stenosis.'
    },
    {
      code: '#imp',
      title: 'Impression Header',
      modality: 'ALL',
      text: '\nIMPRESSION:\n- Unremarkable examination with no acute radiologic abnormality detected.'
    }
  ];

  function loadCustomSnippets() {
    try {
      if (typeof localStorage === 'undefined') return [];
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((s) => s && typeof s.code === 'string' && typeof s.text === 'string');
    } catch {
      return [];
    }
  }

  function saveCustomSnippets(list) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    } catch { /* ignore storage quota */ }
  }

  function getAllSnippets() {
    const custom = loadCustomSnippets().map((item) => ({ ...item, custom: true }));
    const customCodes = new Set(custom.map((c) => c.code.toLowerCase()));
    const builtins = BUILTIN_SNIPPETS.filter((b) => !customCodes.has(b.code.toLowerCase()));
    return [...custom, ...builtins];
  }

  function normalizeCode(rawCode) {
    const trimmed = String(rawCode || '').trim().replace(/\s+/g, '');
    if (!trimmed) return '';
    return trimmed.startsWith('#') ? trimmed.toLowerCase() : `#${trimmed.toLowerCase()}`;
  }

  function findSnippetByCode(rawCode) {
    const code = normalizeCode(rawCode);
    if (!code) return null;
    return getAllSnippets().find((s) => s.code.toLowerCase() === code) || null;
  }

  function addCustomSnippet(entry) {
    const code = normalizeCode(entry && entry.code);
    const title = String((entry && entry.title) || code).trim();
    const text = String((entry && entry.text) || '').trim();
    if (!code || code.length < 2 || !text) {
      throw new Error('أدخل كود الاختصار (مثل #ncard) والنص الطبي المقابل.');
    }
    const existing = loadCustomSnippets().filter((s) => s.code.toLowerCase() !== code);
    existing.unshift({
      code,
      title: title || code,
      modality: String((entry && entry.modality) || 'Custom'),
      text
    });
    saveCustomSnippets(existing);
    return existing[0];
  }

  const api = {
    BUILTIN_SNIPPETS,
    getAllSnippets,
    findSnippetByCode,
    addCustomSnippet,
    normalizeCode
  };

  globalThis.ManzoumaSnippets = api;
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  }
})();
