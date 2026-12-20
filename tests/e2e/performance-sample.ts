export const first = '天光落在安静的海湾，渔船沿堤岸缓缓驶入港口。'
export const text = first + '\n' + Array.from({ length: 16000 }, (_, i) =>
  `第${i + 1}段。海风翻动书页，远处的灯塔在暮色中亮起。`).join('\n')
