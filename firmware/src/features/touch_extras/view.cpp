#include "features/touch_extras/view.h"
#include "features/touch_extras/store.h"
#include "ui/album_controls.h"
#include "features/display_control/navigation.h"
#include <esp_heap_caps.h>

namespace TouchExtras {
namespace {
enum class Page { Shelf, Memories, Pet };
Page page;
lv_obj_t *shelf, *details, *panel, *art, *status;
namespace Navigation = DisplayControl::Navigation;
lv_img_dsc_t graphic{};
uint16_t *bitmap;
const uint8_t *poses;
int current_card, last_pose=-1;
uint32_t awake_at, checked_at;
String displayed_revision;
using namespace AlbumControls;
lv_obj_t *text(const char *s,int x,int y,int w,const lv_font_t *font,uint32_t color) {
  lv_obj_t *label=lv_label_create(panel);
  lv_label_set_text(label,s);
  lv_obj_set_style_text_font(label,font,0);
  lv_obj_set_style_text_color(label,lv_color_hex(color),0);
  lv_obj_set_width(label,w);
  lv_obj_set_pos(label,x,y);
  return label;
}
void shelfEntry(const char *name, const char *symbol, int y, lv_event_cb_t click) {
  lv_obj_t *row = button(panel, name, 24, y, 432, 125, click, &azoria_font_zh_28);
  lv_obj_align(lv_obj_get_child(row, 0), LV_ALIGN_LEFT_MID, 48, 0);
  auto icon = [row](const char *glyph, lv_align_t edge, int offset, uint32_t color) {
    lv_obj_t *label = lv_label_create(row);
    lv_label_set_text(label, glyph);
    lv_obj_set_style_text_font(label, &lv_font_montserrat_18, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_align(label, edge, offset, 0);
  };
  icon(symbol, LV_ALIGN_LEFT_MID, 6, accent);
  icon(LV_SYMBOL_RIGHT, LV_ALIGN_RIGHT_MID, -7, secondary);
}
void draw(Page target);
void back() {
  lv_obj_add_flag(panel,LV_OBJ_FLAG_HIDDEN);
  if (page != Page::Shelf) {
    panel = shelf;
    page = Page::Shelf;
  }
}
void drawImage(int side,int zoom,int cx,int cy) {
  lv_img_cache_invalidate_src(&graphic);
  graphic.header.cf=LV_IMG_CF_TRUE_COLOR; graphic.header.w=graphic.header.h=side;
  graphic.data_size=side*side*2; graphic.data=reinterpret_cast<uint8_t *>(bitmap);
  art=lv_img_create(panel);
  lv_obj_clear_flag(art,LV_OBJ_FLAG_CLICKABLE);
  lv_img_set_src(art,&graphic); lv_img_set_zoom(art,zoom);
  lv_img_set_antialias(art,page!=Page::Pet);
  lv_obj_set_pos(art,cx-side/2,cy-side/2);
}
void draw(Page target) {
  if (target != Page::Shelf && panel == shelf) {
    panel = details;
    lv_obj_clear_flag(panel, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(panel);
    Navigation::enter(panel, back, nullptr, true);
  }
  page=target;
  lv_obj_clean(panel);
  lv_img_cache_invalidate_src(&graphic);
  art=status=nullptr;
  const char *heading=page==Page::Shelf?"TF 卡":page==Page::Memories?"信息岛回忆":"像素宠物";
  text(heading,24,22,310,&azoria_font_zh_28,ink);
  button(panel, LV_SYMBOL_LEFT, 364, 16, 92, 50, Navigation::back, &lv_font_montserrat_18);
  if (!available()) {text("插入 TF 卡后重启 Touch",24,185,430,&azoria_font_zh_28,secondary);return;}
  if (page==Page::Shelf) {
    shelfEntry("信息岛回忆相册", LV_SYMBOL_IMAGE, 112, [](lv_event_t *){current_card=0;draw(Page::Memories);});
    shelfEntry("桌面像素宠物", LV_SYMBOL_HOME, 263, [](lv_event_t *){awake_at=millis();draw(Page::Pet);});
    return;
  }
  if (!bitmap) bitmap=static_cast<uint16_t *>(heap_caps_malloc(kCoverSide*kCoverSide*2,MALLOC_CAP_SPIRAM|MALLOC_CAP_8BIT));
  if (!bitmap) {text("图像内存暂不可用",24,185,430,&azoria_font_zh_28,secondary);return;}
  if (page==Page::Memories) {
    displayed_revision=memoryHash();
    const int total=memoryCount();
    if (!total) {text("在 YangCi 信息岛点「收藏」",24,190,440,&azoria_font_zh_28,secondary);return;}
    current_card=constrain(current_card,0,total-1);
    MemoryCard card;
    if (!readMemory(current_card,card,bitmap)) {text("读取收藏失败",24,185,430,&azoria_font_zh_28,secondary);return;}
    if (card.cover) drawImage(kCoverSide,448,95,166);
    const int x=card.cover?186:24;
    text(card.date.c_str(),x,111,466-x,&lv_font_montserrat_18,secondary);
    auto *title=text(card.title.c_str(),x,150,466-x,&azoria_font_zh_28,ink);
    lv_label_set_long_mode(title,LV_LABEL_LONG_DOT);lv_obj_set_height(title,80);
    auto *body=text(card.detail.c_str(),24,259,432,&azoria_font_zh_16,ink);
    lv_obj_set_height(body,127);lv_obj_add_flag(body,LV_OBJ_FLAG_SCROLLABLE);
    if (current_card>0) button(panel,"更新",24,405,100,52,[](lv_event_t *){--current_card;draw(Page::Memories);});
    if (current_card+1<total) button(panel,"更早",356,405,100,52,[](lv_event_t *){++current_card;draw(Page::Memories);});
    char count[24];snprintf(count,sizeof(count),"%d / %d",current_card+1,total);
    lv_obj_set_style_text_align(text(count,156,421,168,&lv_font_montserrat_16,secondary),LV_TEXT_ALIGN_CENTER,0);
    Serial.printf("TOUCH_MEMORY,card=%d,total=%d,cover=%d\n",current_card,total,card.cover);
  } else {
    poses = petFrames();
    if (!poses) {text("宠物文件读取失败",24,185,432,&azoria_font_zh_28,secondary);return;}
    last_pose=-1;
    memset(bitmap, 0, kPetSide * kPetSide * sizeof(*bitmap));
    drawImage(kPetSide,2048,240,225);
    lv_obj_add_flag(art,LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(art,[](lv_event_t *){awake_at=millis();},LV_EVENT_CLICKED,nullptr);
    status=text("",40,354,400,&azoria_font_zh_28,secondary);
    lv_obj_set_style_text_align(status,LV_TEXT_ALIGN_CENTER,0);
    button(panel,"摸摸",177,410,126,48,[](lv_event_t *){awake_at=millis();});
  }
}
}  // namespace
bool visible() {return panel && !lv_obj_has_flag(panel,LV_OBJ_FLAG_HIDDEN);}
void show(lv_obj_t *parent) {
  if (!shelf) {
    for (auto **slot : {&shelf, &details}) {
      auto *layer = *slot = lv_obj_create(parent);
      lv_obj_add_flag(layer, LV_OBJ_FLAG_HIDDEN);
      lv_obj_remove_style_all(layer);
      lv_obj_set_size(layer, 480, 480);
      lv_obj_clear_flag(layer, LV_OBJ_FLAG_SCROLLABLE | LV_OBJ_FLAG_GESTURE_BUBBLE);
      lv_obj_set_style_bg_opa(layer, LV_OPA_COVER, 0);
      lv_obj_set_style_bg_color(layer, lv_color_hex(AlbumControls::background), 0);
    }
  }
  panel=shelf;
  lv_obj_clear_flag(panel,LV_OBJ_FLAG_HIDDEN);lv_obj_move_foreground(panel);
  Navigation::enter(panel, back);
  draw(Page::Shelf);
  Serial.println("TOUCH_EXTRAS,opened=1");
}
void refresh(bool playing) {
  if (!visible()) return;
  const uint32_t now=millis();
  if (page==Page::Memories && now-checked_at>=1000) {
    checked_at=now;
    if (displayed_revision!=memoryHash()) draw(Page::Memories);
  }
  if (page!=Page::Pet || !status || !poses) return;
  const int mode=playing?2:(now-awake_at>=20000?1:0);
  const int pose=mode*2+(now/(mode==2?250:mode==1?900:520))%2;
  if (pose==last_pose) return;
  for (int i=0;i<kPetSide*kPetSide;++i) bitmap[i]=petPalette[poses[pose*kPetSide*kPetSide+i]];
  if (last_pose<0 || last_pose/2!=mode) {
    lv_label_set_text(status,mode==2?"听歌中":mode==1?"打盹中":"醒着呢");
    Serial.printf("TOUCH_PET,mode=%d,source=tf\n",mode);
  }
  last_pose=pose;lv_img_cache_invalidate_src(&graphic);lv_obj_invalidate(art);
}
}  // namespace TouchExtras
