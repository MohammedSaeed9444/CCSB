// مِرسال — خادم ملفات ثابتة للتطوير المحلي فقط.
// كل المنطق (الحسابات، الرسائل، الوقت الفعلي، الصور) يعمل على Supabase،
// لذا يمكن نشر مجلد public على أي استضافة ثابتة (GitHub Pages، Netlify، Vercel…).
const express = require('express');
const path = require('path');

const PORT = process.env.PORT || 3000;
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.listen(PORT, () => console.log(`مِرسال يعمل على http://localhost:${PORT}`));
