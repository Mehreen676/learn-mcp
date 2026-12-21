# Client — Stockroom Capstone

## The client

A local grocery shop / godown owner in Pakistan, interviewed on 22 December 2026
after watching the Step 21 demo video. He asked not to be named in the public
repository, so he is described by role only.

## His problem, in his words

> "Mera sab se bara masla ye hai ke mujhe pata hi nahi chalta meri dukaan me
> kya para hai aur kya khatam ho gaya hai. Customer aata hai, cheez mangta hai,
> me kehta hun 'hai hai', phir larka godown me ja ke kehta hai 'sahab ye to
> khatam hai'. Customer gussa ho ke chala jata hai. Mera roz ka nuqsan ho raha
> hai is se."
>
> (My biggest problem is I simply do not know what is in my shop and what has
> finished. A customer asks for something, I say "yes, we have it", then my
> worker goes to the godown and says "sir, this is finished". The customer
> leaves angry. I lose money every day because of this.)

## How he tracks stock today

> "Abhi to register pe rakhte hain. Moti wali copy hai. Larkay likhna bhool
> jate hain, phir hisaab idhar udhar ho jata hai. Kabhi kabhi to copy hi nahi
> milti, pata nahi kahan rakh di."
>
> (Right now it is a paper register, a thick notebook. The workers forget to
> write entries, then the accounts go here and there. Sometimes the notebook
> itself cannot be found.)

## What he liked in the demo

> "Demo me mujhe sab se kaam ki cheez wo Low Stock wala alert lagi. Ke cheez
> khatam hone se pehle hi pata chal jaye. Aur doosri cheez, mobile pe ghar
> beth ke stock dekhna. Mujhe godown aana hi na pare."
>
> (The most useful thing in the demo was the low-stock alert — knowing before
> something finishes. Second, seeing stock on mobile from home, without
> coming to the godown.)

This matches the capstone design: `low_stock_report` with net suggested
reorder quantities, `stock.low` events, and the inventory dashboard answering
from any MCP client, including on a phone.

## What he asked to change

> "Ek cheez kam lagi, ke ye Urdu me bhi hona chahiye. Mere larke English me
> confuse ho jate hain. Aur bill bhi isi me ban jaye to aur acha hai, alag se
> bill na banana pare."
>
> (One thing is missing: it should also be in Urdu. My workers get confused in
> English. And if the bill/invoice could be made in the same place, that
> would be even better.)

Recorded honestly as requested-but-not-yet-built: an Urdu interface and
invoicing are future work, not claimed as done.

## Price he named

> "Dekho mehnga nahi hona chahiye. Agar sab theek chala to mahine ke
> 2000 - 3000 tak de sakta hun. Pehle 1 mahina free chala ke dekhunga, agar
> kaam ka laga to phir pakka le lunga."
>
> (It should not be expensive. If everything works, I can pay Rs 2,000–3,000
> a month. First I will run it free for one month; if it proves useful, I
> will take it for sure.)

So the honest local price point is **PKR 2,000–3,000/month after a free trial
month**, well below the earlier draft figure. The Free plan in Step 20
billing covers the trial month.

## Acceptance tests agreed from this interview

1. Ask "what is low on stock?" and get the low items with suggested reorder
   quantities before they finish. — Covered by `low_stock_report`, verified
   in Step 21 evals (28/28 claude.ai and ChatGPT).
2. Check stock from a phone without visiting the godown. — Covered by the
   remote MCP server answering in Claude/ChatGPT mobile; dashboard verified
   in evals.
3. Urdu answers for workers. — **Not yet built**, recorded as future work.
4. Invoice/bill generation in the same tool. — **Not yet built**, recorded
   as future work.

Nothing in this file is invented: the quotes are the client's own answers to
the five interview questions, and the two unbuilt requests are labelled as
such.
