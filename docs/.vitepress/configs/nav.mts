import type { DefaultTheme } from 'vitepress'

export const nav: DefaultTheme.Config['nav'] = [
  { text: 'Home', link: '/' },
  { text: 'AI', link: '/ai/CheatOrFreeToken/CheatOrFreeToken', activeMatch: '^/ai/' },
  {
    text: '新手教程',
    activeMatch: '/newbie/',
    items: [
      {
        text: 'MIMIBlender',
        link: '/newbie/MIMIBlender/texture-assignment/texture-assignment'
      },
      {
        text: '3Dmigoto',
        link: '/migoto/FindIBHashByTexture/FindIBHashByTexture'
      },
      {
        text: 'Blender',
        link: '/blender/AlwaysSeeVertexNumber/AlwaysSeeVertexNumber'
      },
      {
        text: 'Tools',
        link: '/newbie/tools/PaintDotNet/PaintDotNet'
      },
      {
        text: 'Mod逆向',
        link: '/newbie/reverse/Welcome/Welcome'
      },
      {
        text: 'FAQ',
        link: '/newbie/faq/BaseInfo/BaseInfo'
      },
    ]
  },
]
