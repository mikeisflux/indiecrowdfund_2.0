import Link from "next/link";
import { NetworkBanner } from "@/components/network/network-banner";
import { selectNetworkSites } from "@/lib/network/sites";

// Our own copy of the network strip, drawn in the site's theme tokens so it
// follows light/dark like everything else. Same component the other sites
// frame; IndieCrowdfund leaves itself out.
const FOOTER_PALETTE = {
  bg: "hsl(var(--card))",
  fg: "hsl(var(--card-foreground))",
  muted: "hsl(var(--muted-foreground))",
  border: "hsl(var(--border))",
  chip: "hsl(var(--muted) / 0.5)",
};

export function Footer() {
  return (
    <footer className="border-t py-12 bg-background">
      <div className="container">
        <div className="mb-10">
          <NetworkBanner sites={selectNetworkSites({ exclude: ["indiecrowdfund"] })} layout="strip" palette={FOOTER_PALETTE} from="indiecrowdfund" />
        </div>
        <div className="grid gap-8 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
          <div>
            <h4 className="mb-4 font-semibold">IndieCrowdFund</h4>
            <p className="text-sm text-muted-foreground">
              The best Kickstarter alternative for independent creators. Crowdfund your creative projects with lower fees, better tools, and a passionate backer community.
            </p>
          </div>
          <div>
            <h4 className="mb-4 font-semibold">Crowdfunds</h4>
            <ul className="space-y-2 text-sm text-muted-foreground">
              <li><Link href="/crowdfunds" className="hover:text-foreground">All Projects</Link></li>
              <li><Link href="/crowdfunds?category=games" className="hover:text-foreground">Games</Link></li>
              <li><Link href="/crowdfunds?category=technology" className="hover:text-foreground">Technology</Link></li>
              <li><Link href="/crowdfunds?category=art" className="hover:text-foreground">Art</Link></li>
              <li><Link href="/press" className="hover:text-foreground">Press</Link></li>
            </ul>
          </div>
          <div>
            <h4 className="mb-4 font-semibold">For Creators</h4>
            <ul className="space-y-2 text-sm text-muted-foreground">
              <li><Link href="/projects/new" className="hover:text-foreground">Start a Project</Link></li>
              <li><Link href="/creator-handbook" className="hover:text-foreground">Creator Handbook</Link></li>
              <li><Link href="/indiekit-handbook" className="hover:text-foreground">IndieKit Handbook</Link></li>
              <li><Link href="/fees" className="hover:text-foreground">Fees & Pricing</Link></li>
              <li><Link href="/success-stories" className="hover:text-foreground">Success Stories</Link></li>
            </ul>
          </div>
          <div>
            <h4 className="mb-4 font-semibold">For Backers</h4>
            <ul className="space-y-2 text-sm text-muted-foreground">
              <li><Link href="/backer-handbook" className="hover:text-foreground">Backer Handbook</Link></li>
              <li><Link href="/what-is-divinitycoin" className="hover:text-foreground">What is Divinity Payments?</Link></li>
              <li><Link href="/backer-handbook#divinitycoin" className="hover:text-foreground">Paying with Divinity Payments</Link></li>
              <li><Link href="/backer-handbook#paypal" className="hover:text-foreground">Paying with PayPal</Link></li>
              <li><Link href="/backer-handbook#whop" className="hover:text-foreground">Paying with Whop</Link></li>
              <li><Link href="/backer-handbook#dashboard" className="hover:text-foreground">Backer Dashboard Guide</Link></li>
              <li><Link href="/dashboard/backer" className="hover:text-foreground">My Pledges</Link></li>
            </ul>
          </div>
          <div>
            <h4 className="mb-4 font-semibold">Support</h4>
            <ul className="space-y-2 text-sm text-muted-foreground">
              <li><Link href="/help" className="hover:text-foreground">Help Center</Link></li>
              <li><Link href="/grant-program" className="hover:text-foreground">Grant Program</Link></li>
              <li><Link href="/faq" className="hover:text-foreground">FAQ</Link></li>
              <li><Link href="/contact" className="hover:text-foreground">Contact Us</Link></li>
              <li><Link href="/about-us" className="hover:text-foreground">About Us</Link></li>
              <li><Link href="/terms" className="hover:text-foreground">Terms of Service</Link></li>
              <li><Link href="/privacy" className="hover:text-foreground">Privacy Policy</Link></li>
              <li><Link href="/trust-safety" className="hover:text-foreground">Trust & Safety</Link></li>
              <li><Link href="/api-docs" className="hover:text-foreground">Developer API</Link></li>
            </ul>
          </div>
        </div>
        <div className="mt-8 border-t pt-8 text-center text-sm text-muted-foreground">
          <p>&copy; {new Date().getFullYear()} IndieCrowdfund. All rights reserved.</p>
        </div>
      </div>
    </footer>
  );
}
